"""Present standard MCP forms through the existing question/receipt channel."""
import json
import math
from urllib.parse import urlsplit

from jsonschema import Draft202012Validator, FormatChecker
from jsonschema.exceptions import SchemaError


def elicitation_request(params):
    if params.get("mode") == "url":
        url, identity = params.get("url"), params.get("elicitationId")
        try:
            parsed = urlsplit(url) if isinstance(url, str) else None
            valid = (parsed and parsed.hostname and not parsed.username and not parsed.password
                     and (parsed.scheme == "https" or parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"})
                     and not any(char.isspace() or ord(char) < 32 or ord(char) == 127 or char == "\\" for char in url)
                     and 0 < len(url) <= 8192 and parsed.port != 0)
        except ValueError:
            valid = False
        if not valid or not isinstance(identity, str) or not identity:
            raise ValueError("工具网页地址不可用，请在原工具核验")
        actions = {"允许继续网页流程": "accept", "取消此次流程": "cancel"}
        prompts = [{"header": "网页流程", "question": "请核对工具来源和网址，再选择是否继续。",
                    "options": [{"label": label, "description": ""} for label in actions], "custom": False, "multiple": False}]
        return prompts, {"elicitation": {"mode": "url", "actions": actions, "id": identity}}, {
            **elicitation_source(params), "url": url}
    return elicitation_form(params)


def elicitation_source(params):
    server, message = params.get("serverName"), params.get("message")
    if not isinstance(server, str) or not server or not isinstance(message, str):
        raise ValueError("此工具请求来源不可用")
    return {"server": server[:200], "message": message[:4000]}


def elicitation_form(params):
    schema = params.get("requestedSchema")
    if params.get("mode") != "form" or not isinstance(schema, dict) or schema.get("type") != "object":
        raise ValueError("此工具请求尚不支持，请在原工具处理")
    properties, required = schema.get("properties"), schema.get("required", [])
    if (not isinstance(properties, dict) or len(properties) > 32
            or not isinstance(required, list) or any(not isinstance(key, str) or key not in properties for key in required)
            or set(schema) - {"$schema", "type", "properties", "required"}):
        raise ValueError("此工具表单格式暂不支持")
    prompts, fields = [], []
    for key, field in properties.items():
        if not isinstance(key, str) or not isinstance(field, dict):
            raise ValueError("此工具表单字段不可用")
        kind = field.get("type")
        common = {"type", "title", "description", "default"}
        allowed = {"string": {"minLength", "maxLength", "format", "enum", "enumNames", "oneOf"},
                   "number": {"minimum", "maximum"}, "integer": {"minimum", "maximum"},
                   "boolean": set(), "array": {"items", "minItems", "maxItems"}}
        if not isinstance(kind, str) or kind not in allowed or set(field) - common - allowed[kind]:
            raise ValueError("此工具表单字段类型暂不支持")
        options, values = [], None
        choice = field.get("items") if kind == "array" else field
        if not isinstance(choice, dict):
            raise ValueError("此工具表单选项不可用")
        if kind == "array" and (choice.get("type") != "string" or set(choice) - {"type", "enum", "anyOf"}):
            raise ValueError("此工具表单多选格式暂不支持")
        enums = choice.get("oneOf", choice.get("anyOf"))
        if "enum" in choice:
            values = choice["enum"]
            titles = field.get("enumNames", values)
        elif isinstance(enums, list):
            if any(not isinstance(item, dict) or set(item) - {"const", "title"} for item in enums):
                raise ValueError("此工具表单选项不可用")
            values = [item.get("const") for item in enums]
            titles = [item.get("title", item.get("const")) for item in enums]
        elif kind == "boolean":
            values, titles = [True, False], ["是", "否"]
        elif kind == "array":
            raise ValueError("此工具表单多选缺少选项")
        if values is not None:
            if (not isinstance(values, list) or not 1 <= len(values) <= 32
                    or kind != "boolean" and any(not isinstance(value, str) or not value.strip() for value in values)
                    or len({json.dumps(value) for value in values}) != len(values)
                    or not isinstance(titles, list) or len(titles) != len(values)
                    or any(not isinstance(title, str) or not title.strip() or len(title) > 4000 for title in titles)):
                raise ValueError("此工具表单选项不可用")
            # Do not confuse duplicate display titles with the native wire value.
            labels = titles if len(set(titles)) == len(titles) else [str(value) for value in values]
            options = [{"label": label, "description": ""} for label in labels]
        else:
            labels = []
        if field.get("format") not in (None, "email", "uri", "date", "date-time"):
            raise ValueError("此工具表单输入格式暂不支持")
        title = field.get("title") or key
        description = field.get("description") or ""
        if not isinstance(title, str) or not isinstance(description, str):
            raise ValueError("此工具表单说明不可用")
        prompts.append({"header": title[:100], "question": description[:4000] or title[:4000],
                        "options": options, "multiple": kind == "array", "custom": values is None,
                        "required": key in required,
                        "field": {name: value for name, value in field.items() if name in {
                            "type", "minimum", "maximum", "minLength", "maxLength", "format", "minItems", "maxItems"}}})
        fields.append({"key": key, "type": kind, "choices": dict(zip(labels, values)) if values is not None else None})
    try:
        Draft202012Validator.check_schema(schema)
    except SchemaError:
        raise ValueError("此工具表单校验规则不可用") from None
    if not fields:
        # This local choice is not a requested schema field; the wire content stays {}.
        prompts.append({"header": "工具确认", "question": "请核对上方工具来源和请求内容，再确认是否继续。",
                        "options": [{"label": "确认继续", "description": ""}], "custom": False, "multiple": False})
    return prompts, {"elicitation": {"schema": schema, "fields": fields}}, elicitation_source(params)


def elicitation_response(context, answers, reject):
    if reject:
        return {"action": "decline", "content": None, "_meta": None}
    if context.get("mode") == "url":
        return {"action": context["actions"][answers[0][0]], "content": None, "_meta": None}
    content = {}
    for field, values in zip(context["fields"], answers):
        key, kind = field["key"], field["type"]
        if not values and key not in context["schema"].get("required", []):
            continue
        if field["choices"] is not None:
            value = [field["choices"][label] for label in values]
            value = value if kind == "array" else value[0]
        elif kind in {"number", "integer"}:
            try:
                value = json.loads(values[0])
            except (ValueError, IndexError):
                raise ValueError("请填写有效数字") from None
            if type(value) not in (int, float) or isinstance(value, float) and not math.isfinite(value):
                raise ValueError("请填写有效数字")
        else:
            value = values[0]
        content[key] = value
    validator = Draft202012Validator(context["schema"], format_checker=FormatChecker())
    if not validator.is_valid(content):
        raise ValueError("回答不符合工具表单的格式或范围，请修改后再提交")
    return {"action": "accept", "content": content, "_meta": None}
