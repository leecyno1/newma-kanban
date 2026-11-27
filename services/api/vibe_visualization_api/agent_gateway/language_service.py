"""Owned, read-only language-server processes. Never launch a project's tools."""
from __future__ import annotations

import asyncio
import json
import os
import re
import signal
import shutil
import secrets
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

VIRTUAL_ROOT = "file:///workspace/"
LANGUAGES = {".ts": "typescript", ".tsx": "typescriptreact", ".mts": "typescript", ".cts": "typescript",
             ".js": "javascript", ".jsx": "javascriptreact", ".mjs": "javascript", ".cjs": "javascript"}
MAX_MESSAGE = 3 * 1024 * 1024
RESERVED_NAMES = set("break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with implements interface let package private protected public static yield await".split())


def valid_symbol_name(name):
    return isinstance(name, str) and len(name) <= 256 and name.replace("$", "_").isidentifier() and name not in RESERVED_NAMES


def hint_text(value):
    if isinstance(value, str):
        return value[:32768]
    if isinstance(value, dict):
        text = hint_text(value.get("value", ""))
        if value.get("kind") == "markdown":
            # Pinned TS-LS always formats hover as markdown despite contentFormat.
            # Keep code itself literal; only unwrap its fences and JSDoc labels.
            text = re.sub(r"(?m)^```[^\n]*\n?|^```$", "", text)
            text = re.sub(r"(?m)^\*(@\w+)\* `([^`]+)`", r"\1 \2", text)
        return text.strip()
    if isinstance(value, list):
        return "\n\n".join(hint_text(item) for item in value)[:32768]
    return ""


def code_hint(method, value):
    if not value:
        return None
    if method == "textDocument/hover":
        return {"contents": {"kind": "plaintext", "value": hint_text(value.get("contents"))}}
    signatures = []
    for item in value.get("signatures", [])[:20]:
        label, parameters = item["label"][:32768], []
        for parameter in item.get("parameters", [])[:100]:
            area = parameter["label"]
            if isinstance(area, str):
                start = label.find(area)
                area = [len(label[:start].encode("utf-16-le")) // 2, len(label[:start + len(area)].encode("utf-16-le")) // 2] if start >= 0 else [-1, -1]
            if (not isinstance(area, (tuple, list)) or len(area) != 2
                    or any(type(offset) is not int for offset in area) or not 0 <= area[0] <= area[1] <= len(label.encode("utf-16-le")) // 2):
                area = [0, 0]
            parameters.append({"label": area, "documentation": hint_text(parameter.get("documentation"))})
        signatures.append({"label": label, "documentation": hint_text(item.get("documentation")), "parameters": parameters,
                           **({"activeParameter": item["activeParameter"]} if type(item.get("activeParameter")) is int and item["activeParameter"] >= 0 else {})})
    return {"signatures": signatures,
            "activeSignature": min(max(value.get("activeSignature") or 0, 0), max(0, len(signatures) - 1)),
            **({"activeParameter": value["activeParameter"]} if type(value.get("activeParameter")) is int and value["activeParameter"] >= 0 else {})}


class LanguageServiceManager:
    def __init__(self, tool_root: Path):
        self.tool_root = tool_root.resolve()
        self.node = shutil.which("node")
        self.sessions = set()

    @property
    def supported(self):
        return bool(os.name == "posix" and self.node and all((self.tool_root / name).is_file() for name in (
            "node_modules/typescript-language-server/lib/cli.mjs", "node_modules/typescript/lib/tsserver.js", "no-plugins.cjs")))

    async def start(self, root: Path, validate):
        if not self.supported:
            raise ValueError("代码语言服务未安装")
        if len(self.sessions) >= 4:
            raise ValueError("代码分析窗口已达上限，请关闭其他工程编辑器")
        session = LanguageSession(self, root.resolve(), validate)
        self.sessions.add(session)
        try:
            await session.start()
        except BaseException:
            await session.close()
            raise
        return session

    async def shutdown(self):
        await asyncio.gather(*(session.close() for session in list(self.sessions)))


class LanguageSession:
    def __init__(self, manager, root, validate):
        self.manager, self.root, self.validate = manager, root, validate
        self.process = None
        self.opened = {}
        self.initialized = False
        self.pending = {}
        self.completion_generation = 0
        self.completions = {}

    def invalidate_completions(self):
        # TS-LS resets its cache for EVERY completion request, even in another file.
        self.completion_generation += 1
        self.completions.clear()

    def current_completion(self, request):
        return (request.get("generation") == self.completion_generation
                and request.get("name") in self.opened
                and self.opened[request["name"]] == request.get("version"))

    @staticmethod
    def completion_item(item, token):
        # The browser never receives or supplies the language server's cache data.
        result = {key: item[key] for key in ("label", "labelDetails", "kind", "detail", "documentation", "sortText",
                  "filterText", "insertText", "insertTextFormat", "textEdit", "additionalTextEdits") if key in item}
        return {**result, "data": {"token": token}, "requiresCommand": bool(item.get("command"))}

    async def start(self):
        tools = self.manager.tool_root
        # No inherited model credentials, NODE_PATH, project scripts or npm hooks.
        env = {key: os.environ[key] for key in ("PATH", "LANG", "TMPDIR", "SYSTEMROOT") if key in os.environ}
        env["NODE_OPTIONS"] = "--require=" + str(tools / "no-plugins.cjs")
        self.process = await asyncio.create_subprocess_exec(self.manager.node,
            str(tools / "node_modules/typescript-language-server/lib/cli.mjs"), "--stdio", "--log-level", "1",
            cwd=tools, env=env, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, start_new_session=True, limit=MAX_MESSAGE)

    async def close(self):
        process, self.process = self.process, None
        try:
            if process and process.returncode is None:
                # Kill only our process group, including its owned tsserver child.
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    await asyncio.wait_for(process.wait(), 3)
                except TimeoutError:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    await process.wait()
        finally:
            self.manager.sessions.discard(self)

    def path(self, uri):
        if not isinstance(uri, str) or not uri.startswith(VIRTUAL_ROOT):
            raise ValueError("定义目标不在当前工程可读范围")
        parsed = urlsplit(uri)
        if parsed.query or parsed.fragment:
            raise ValueError("代码文件地址无效")
        name = unquote(parsed.path[len("/workspace/"):])
        relative = Path(name)
        if not name or relative.is_absolute() or ".." in relative.parts or "\x00" in name:
            raise ValueError("代码文件地址无效")
        path = (self.root / relative).resolve()
        if not path.is_relative_to(self.root):
            raise ValueError("定义目标不在当前工程可读范围")
        return name, path

    def public_uri(self, uri, *, editable=False):
        parsed = urlsplit(uri)
        if parsed.scheme != "file" or parsed.netloc or parsed.query or parsed.fragment:
            return None
        path = Path(unquote(parsed.path)).resolve()
        if not path.is_relative_to(self.root):
            return None
        name = path.relative_to(self.root).as_posix()
        try:
            document = self.validate(name)
            if editable and (not isinstance(document, dict) or not document.get("editable")):
                return None
        except (ValueError, OSError):
            return None
        return VIRTUAL_ROOT + quote(name, safe="/")

    async def rename_edits(self, value, label="重命名"):
        if not value:
            return {"changes": {}}
        changes = dict(value.get("changes") or {})
        for change in value.get("documentChanges") or []:
            if "kind" in change or "textDocument" not in change:
                raise ValueError(f"此{label}包含文件操作，未应用，请在原 IDE 处理")
            uri = change["textDocument"]["uri"]
            if uri in changes:
                raise ValueError(f"{label}包含重复文件改动，请重新预览")
            version = change["textDocument"].get("version")
            if version is not None:
                actual = Path(unquote(urlsplit(uri).path)).resolve()
                if not actual.is_relative_to(self.root) or self.opened.get(actual.relative_to(self.root).as_posix()) != version:
                    raise ValueError(f"{label}文件版本已变化，请重新预览")
            changes[uri] = change["edits"]
        if len(changes) > 80 or sum(len(edits) for edits in changes.values()) > 2000:
            raise ValueError(f"{label}范围超过80文件或2000处，未应用，请在原 IDE 处理")
        result = {}
        for uri, edits in changes.items():
            public = await asyncio.to_thread(self.public_uri, uri, editable=True)
            if not public:
                raise ValueError(f"{label}涉及只读、依赖或工程范围外文件，整批未应用")
            result[public] = [{"range": edit["range"], "newText": edit["newText"]} for edit in edits]
        return {"changes": result}

    async def quick_fixes(self, actions):
        items = []
        for action in (actions or [])[:50]:
            if not isinstance(action.get("title"), str):
                continue
            item = {"title": action["title"]}
            reason = (action.get("disabled") or {}).get("reason")
            command = action.get("command")
            if command:
                # Pinned TS-LS wraps text fixes in a command even when it is a
                # no-op. Only action.commands performs extra work; never run it.
                arguments = command.get("arguments") if isinstance(command, dict) else None
                if (not isinstance(command, dict) or command.get("command") != "_typescript.applyCodeActionCommand"
                        or not isinstance(arguments, list) or len(arguments) != 1
                        or not isinstance(arguments[0], dict) or not isinstance(arguments[0].get("action"), dict)
                        or arguments[0]["action"].get("commands")):
                    reason = "此方案需要额外执行命令，请在原 IDE 处理"
            if not reason:
                try:
                    edit = await self.rename_edits(action.get("edit"), "快速修复")
                    if not any(edit["changes"].values()):
                        reason = "此方案没有可预览的文本改动，请在原 IDE 处理"
                    else:
                        item["edit"] = edit
                except ValueError as error:
                    reason = str(error)
            if reason:
                item["disabled"] = {"reason": reason}
            items.append(item)
        return {"items": items, "truncated": len(actions or []) > 50}

    async def write(self, message):
        data = json.dumps(message, ensure_ascii=False).encode()
        if len(data) > MAX_MESSAGE:
            raise ValueError("代码消息过大")
        self.process.stdin.write(f"Content-Length: {len(data)}\r\n\r\n".encode() + data)
        await self.process.stdin.drain()

    async def send(self, message):
        if not isinstance(message, dict):
            raise ValueError("代码消息无效")
        method, params = message.get("method"), message.get("params") or {}
        allowed = {"initialize", "initialized", "textDocument/didOpen", "textDocument/didChange",
                   "textDocument/didClose", "textDocument/definition", "textDocument/completion",
                   "completionItem/resolve", "textDocument/references", "textDocument/documentSymbol", "textDocument/prepareRename", "textDocument/rename", "textDocument/formatting", "textDocument/codeAction", "textDocument/hover", "textDocument/signatureHelp", "$/cancelRequest"}
        if method not in allowed or not isinstance(params, dict):
            raise ValueError("此代码分析接口只支持诊断、导航、格式化、草稿补全与快速修复")
        request = {"method": method}
        if method == "initialize":
            if self.initialized:
                raise ValueError("代码服务已经初始化")
            self.initialized = True
            params = {"processId": None, "rootUri": self.root.as_uri(), "workspaceFolders": [{"uri": self.root.as_uri(), "name": "工程"}],
                "capabilities": {"textDocument": {"publishDiagnostics": {"versionSupport": True}, "definition": {"linkSupport": False},
                    "references": {}, "hover": {"contentFormat": ["plaintext"]}, "signatureHelp": {"signatureInformation": {
                        "documentationFormat": ["plaintext"], "parameterInformation": {"labelOffsetSupport": True}, "activeParameterSupport": True}},
                    "codeAction": {"codeActionLiteralSupport": {"codeActionKind": {"valueSet": ["quickfix"]}}}, "documentSymbol": {"hierarchicalDocumentSymbolSupport": True}, "rename": {"prepareSupport": True}, "completion": {"completionItem": {"snippetSupport": True, "labelDetailsSupport": True,
                        "documentationFormat": ["plaintext"], "resolveSupport": {"properties": ["detail", "documentation", "additionalTextEdits"]}}}}},
                "initializationOptions": {"disableAutomaticTypingAcquisition": True, "plugins": [], "hostInfo": "newma-desk", "maxTsServerMemory": 1024,
                    "tsserver": {"path": str(self.manager.tool_root / "node_modules/typescript/lib/tsserver.js"),
                                 "logVerbosity": "off", "trace": "off", "useSyntaxServer": "never"}}}
        elif not self.initialized:
            raise ValueError("代码服务尚未初始化")
        elif method == "completionItem/resolve":
            token = (params.get("data") or {}).get("token")
            entry = self.completions.get(token) if isinstance(token, str) else None
            if not entry or not self.current_completion(entry):
                raise ValueError("补全已过期，请重新选择")
            request.update({key: entry[key] for key in ("generation", "name", "version")})
            request["token"] = token
            params = entry["item"]
        elif method.startswith("textDocument/"):
            document = params.get("textDocument")
            if not isinstance(document, dict):
                raise ValueError("代码文档无效")
            name, path = self.path(document.get("uri"))
            if method == "textDocument/didOpen":
                await asyncio.to_thread(self.validate, name)
                if path.suffix.lower() not in LANGUAGES or name in self.opened or len(self.opened) >= 80:
                    raise ValueError("文件类型不支持或打开文件过多")
                text = document.get("text")
                if not isinstance(text, str) or len(text.encode()) > 2 * 1024 * 1024:
                    raise ValueError("代码文档过大")
                document = {**document, "languageId": LANGUAGES[path.suffix.lower()]}
                self.opened[name] = document.get("version", 0)
                self.invalidate_completions()
            elif name not in self.opened:
                raise ValueError("请先打开此代码文件")
            elif method == "textDocument/didClose":
                self.opened.pop(name)
                self.invalidate_completions()
            elif method == "textDocument/didChange":
                self.opened[name] = document.get("version")
                self.invalidate_completions()
            elif method == "textDocument/completion":
                self.invalidate_completions()
                request.update(generation=self.completion_generation, name=name, version=self.opened[name])
            elif method == "textDocument/references":
                params = {**params, "context": {"includeDeclaration": True}}
            elif method in {"textDocument/hover", "textDocument/signatureHelp"}:
                await asyncio.to_thread(self.validate, name)
                position = params.get("position") or {}
                if any(type(position.get(key)) is not int or position[key] < 0 for key in ("line", "character")):
                    raise ValueError("代码提示位置无效")
                request.update(name=name, versions=dict(self.opened))
                params = {"textDocument": document, "position": {key: position[key] for key in ("line", "character")}}
                if method == "textDocument/signatureHelp":
                    params["context"] = {"triggerKind": 1, "isRetrigger": False}
            elif method == "textDocument/documentSymbol":
                await asyncio.to_thread(self.validate, name)
                request.update(name=name, version=self.opened[name])
                params = {"textDocument": document}
            elif method == "textDocument/codeAction":
                source = await asyncio.to_thread(self.validate, name)
                if not isinstance(source, dict) or not source.get("editable"):
                    raise ValueError("此文件仅可查看，不能快速修复草稿")
                diagnostics = (params.get("context") or {}).get("diagnostics") or []
                if not isinstance(diagnostics, list) or len(diagnostics) > 500 or not isinstance(params.get("range"), dict):
                    raise ValueError("快速修复位置无效")
                request["versions"] = dict(self.opened)
                params = {"textDocument": document, "range": params["range"], "context": {"only": ["quickfix"],
                    "diagnostics": [{key: item[key] for key in ("range", "message", "severity", "code", "source") if key in item}
                                    for item in diagnostics]}}
            elif method == "textDocument/formatting":
                source = await asyncio.to_thread(self.validate, name)
                if not isinstance(source, dict) or not source.get("editable"):
                    raise ValueError("此文件仅可查看，不能格式化草稿")
                options = params.get("options") or {}
                if (type(options.get("tabSize")) is not int or not 1 <= options["tabSize"] <= 8
                        or type(options.get("insertSpaces")) is not bool):
                    raise ValueError("格式化缩进必须是1–8列，并指定是否使用空格")
                request.update(name=name, version=self.opened[name])
                params = {"textDocument": document, "options": {key: options[key] for key in ("tabSize", "insertSpaces")}}
            elif method in {"textDocument/prepareRename", "textDocument/rename"}:
                source = await asyncio.to_thread(self.validate, name)
                if not isinstance(source, dict) or not source.get("editable"):
                    raise ValueError("此文件仅可查看，不能重命名符号")
                if method == "textDocument/rename" and not valid_symbol_name(params.get("newName")):
                    raise ValueError("请输入有效的符号名称，不能使用关键字")
                request["versions"] = dict(self.opened)
            params = {**params, "textDocument": {**document, "uri": path.as_uri()}}
        if "id" in message:
            self.pending[message["id"]] = request
        await self.write({"jsonrpc": "2.0", **message, "params": params})

    async def receive(self):
        while True:
            size = None
            while line := await self.process.stdout.readline():
                if line == b"\r\n":
                    break
                if line.lower().startswith(b"content-length:"):
                    size = int(line.partition(b":")[2])
            if size is None or not 0 < size <= MAX_MESSAGE:
                raise ValueError("代码语言服务已断开")
            message = json.loads(await self.process.stdout.readexactly(size))
            if "method" in message and "id" in message:
                # Never accept workspace edits, command execution or server prompts.
                await self.write({"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": "Read-only client"}})
                continue
            if message.get("method") == "textDocument/publishDiagnostics":
                params = message.get("params", {})
                uri = await asyncio.to_thread(self.public_uri, params.get("uri", ""))
                if not uri:
                    continue
                # Do not relay relatedInformation URIs or arbitrary server data.
                diagnostics = [{k: d[k] for k in ("range", "severity", "message", "code", "source") if k in d}
                               for d in params.get("diagnostics", [])[:500]]
                return {**message, "params": {"uri": uri, "diagnostics": diagnostics}}
            if "id" in message:
                request = self.pending.pop(message["id"], {})
                method = request.get("method")
                if method == "initialize" and "result" in message:
                    result = message["result"]
                    capabilities = result.get("capabilities") or {}
                    return {**message, "result": {**result, "capabilities": {**capabilities, "experimental": {
                        **(capabilities.get("experimental") or {}), "newmaDocumentFormatting": bool(capabilities.get("documentFormattingProvider")),
                        "newmaQuickFix": bool(capabilities.get("codeActionProvider")),
                        "newmaCodeHints": bool(capabilities.get("hoverProvider") or capabilities.get("signatureHelpProvider"))}}}}
                if method in {"textDocument/hover", "textDocument/signatureHelp"} and "result" in message:
                    try:
                        if request["versions"] != self.opened:
                            return {**message, "result": None}
                        await asyncio.to_thread(self.validate, request["name"])
                        result = code_hint(method, message["result"])
                        return {**message, "result": result if request["versions"] == self.opened else None}
                    except (ValueError, OSError):
                        return {**message, "result": None}
                if method == "textDocument/codeAction" and "result" in message:
                    try:
                        if request["versions"] != self.opened:
                            raise ValueError("草稿版本已变化，请重新读取快速修复")
                        result = await self.quick_fixes(message["result"])
                        if request["versions"] != self.opened:
                            raise ValueError("草稿版本已变化，请重新读取快速修复")
                        return {**message, "result": result}
                    except ValueError as error:
                        return {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32001, "message": str(error)}}
                if method == "textDocument/formatting" and "result" in message:
                    try:
                        if request["name"] not in self.opened or self.opened[request["name"]] != request["version"]:
                            raise ValueError("草稿版本已变化，未应用格式化，请重新操作")
                        source = await asyncio.to_thread(self.validate, request["name"])
                        if not isinstance(source, dict) or not source.get("editable"):
                            raise ValueError("文件已变为只读，未应用格式化")
                        edits = message["result"] or []
                        if not isinstance(edits, list) or len(edits) > 10000:
                            raise ValueError("格式化范围过大，未应用改动")
                        result = []
                        for edit in edits:
                            area = edit.get("range") or {}
                            start, end = area.get("start") or {}, area.get("end") or {}
                            if (not isinstance(edit.get("newText"), str)
                                    or any(type(position.get(key)) is not int or position[key] < 0
                                           for position in (start, end) for key in ("line", "character"))
                                    or (start["line"], start["character"]) > (end["line"], end["character"])):
                                raise ValueError("格式化位置无效，未应用改动")
                            result.append({"range": {key: {field: area[key][field] for field in ("line", "character")}
                                                     for key in ("start", "end")}, "newText": edit["newText"]})
                        if request["name"] not in self.opened or self.opened[request["name"]] != request["version"]:
                            raise ValueError("草稿版本已变化，未应用格式化，请重新操作")
                        return {**message, "result": result}
                    except ValueError as error:
                        return {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32001, "message": str(error)}}
                if method == "textDocument/documentSymbol" and "result" in message:
                    if request["name"] not in self.opened or self.opened[request["name"]] != request["version"]:
                        return {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32001, "message": "草稿版本已变化，请重新读取符号"}}
                    items, truncated = [], False
                    stack = [(item, 0) for item in reversed(message["result"] or [])]
                    while stack and len(items) < 500:
                        item, depth = stack.pop()
                        # Hierarchical symbols belong to the requested open document;
                        # flat SymbolInformation must point to that same readable file.
                        location = item.get("location")
                        if location and await asyncio.to_thread(self.public_uri, location.get("uri", "")) != VIRTUAL_ROOT + quote(request["name"], safe="/"):
                            continue
                        area = item.get("selectionRange") or (location or {}).get("range") or item.get("range")
                        if not isinstance(item.get("name"), str) or not area:
                            continue
                        items.append({"name": item["name"], "kind": item.get("kind", 13), "range": area, "depth": depth})
                        children = item.get("children") or []
                        if depth < 16:
                            stack.extend((child, depth + 1) for child in reversed(children))
                        elif children:
                            truncated = True
                    return {**message, "result": {"items": items, "truncated": truncated or bool(stack)}}
                if method in {"textDocument/prepareRename", "textDocument/rename"} and "result" in message:
                    try:
                        if request["versions"] != self.opened:
                            raise ValueError("草稿版本已变化，请重新预览重命名")
                        result = await self.rename_edits(message["result"]) if method == "textDocument/rename" else message["result"]
                        if request["versions"] != self.opened:
                            raise ValueError("草稿版本已变化，请重新预览重命名")
                        return {**message, "result": result}
                    except ValueError as error:
                        return {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32001, "message": str(error)}}
                if method in {"textDocument/completion", "completionItem/resolve"} and "result" in message:
                    if not self.current_completion(request):
                        return {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32001, "message": "补全已过期，请重新选择"}}
                    value = message["result"]
                    if method == "completionItem/resolve":
                        return {**message, "result": self.completion_item(value, request["token"])}
                    items = value if isinstance(value, list) else (value or {}).get("items", [])
                    result = []
                    for item in items:
                        token = secrets.token_urlsafe(18)
                        self.completions[token] = {**request, "item": item}
                        result.append(self.completion_item(item, token))
                    return {**message, "result": {"items": result, "isIncomplete": not isinstance(value, list) and bool((value or {}).get("isIncomplete"))}}
                if method in {"textDocument/definition", "textDocument/references"} and "result" in message:
                    values = message["result"] or []
                    values = values if isinstance(values, list) else [values]
                    result, uris, excluded = [], {}, 0
                    limited = values[:200] if method == "textDocument/references" else values
                    for value in limited:
                        original = value.get("uri", "")
                        if original not in uris:
                            uris[original] = await asyncio.to_thread(self.public_uri, original)
                        uri = uris[original]
                        if uri:
                            result.append({"uri": uri, "range": value["range"]})
                        else:
                            excluded += 1
                    if method == "textDocument/references":
                        return {**message, "result": {"locations": result, "excluded": excluded, "truncated": len(limited) < len(values)}}
                    if values and not result:
                        return {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32001, "message": "定义位于依赖或工程可读范围之外，请在原 IDE 查看"}}
                    return {**message, "result": result}
                return message
            # Ignore logs and telemetry. No hidden server messages in the UI.
