"""Select one pinned OpenCode 1.x role without loading providers or plugins."""
import json
import re
from pathlib import Path

import yaml


def read_jsonc(path):
    if path.stat().st_size > 2 * 1024 * 1024:
        raise ValueError(f'{path.name}超过2MB，请在原CLI中核验角色配置')
    try:
        text = path.read_text(encoding='utf-8-sig')
        # Match strings first so URLs, escaped quotes and comment-like prompt
        # content remain literal. Native JSONC also accepts trailing commas.
        strings = r'"(?:\\.|[^"\\])*"'
        text = re.sub(strings + r'|//[^\r\n]*|/\*[\s\S]*?\*/',
                      lambda match: match[0] if match[0].startswith('"') else ' ', text)
        text = re.sub(strings + r'|,(?=\s*[}\]])',
                      lambda match: match[0] if match[0].startswith('"') else '', text)
        value = json.loads(text)
        roles = value.get('agent', {})
        if not isinstance(roles, dict) or any(not isinstance(role, dict) for role in roles.values()):
            raise ValueError()
        # This adapter uses the pinned 1.x contract, not the distinct V2 map.
        if value.get('agents'):
            raise ValueError()
        return roles
    except (OSError, UnicodeError, json.JSONDecodeError, AttributeError, ValueError):
        raise ValueError(f'{path.name}角色配置格式无效；请核验1.x的agent定义，不回退到旧角色') from None


def agent_definitions(user, workspace):
    root = Path(workspace).resolve()
    entries = {}

    def merge(scope, roles):
        for name, role in roles.items():
            previous = entries.get(name, (scope, {}))[1]
            # Supported fields are scalar. Keep unadapted keys across layers;
            # a local description must not erase earlier permission/tool rules.
            entries[name] = (scope, previous if isinstance(previous, ValueError) else
                             role if isinstance(role, ValueError) else {**previous, **role})

    def configs(scope, directory, names):
        for name in names:
            path = directory / name
            if path.is_file():
                merge(scope, read_jsonc(path))

    def markdown(scope, directory):
        roles = {}
        for folder in ('agent', 'agents'):
            base = directory / folder
            for path in sorted(base.glob('**/*.md')):
                name = path.relative_to(base).as_posix().removesuffix('.md')
                try:
                    if name in roles:
                        raise ValueError('同一范围有多个同名Agent定义，请先在原CLI中整理')
                    if path.stat().st_size > 512 * 1024:
                        raise ValueError('Agent定义超过512KB，请在原CLI中使用')
                    raw = path.read_text(encoding='utf-8')
                    match = re.match(r'\A---\r?\n(.*?)\r?\n---(?:\r?\n|$)', raw, re.S)
                    meta = yaml.safe_load(match[1]) or {} if match else {}
                    if not isinstance(meta, dict):
                        raise ValueError('Agent前置信息不是对象')
                    roles[name] = {**meta, 'prompt': raw[match.end():] if match else raw}
                except (OSError, UnicodeError, yaml.YAMLError, ValueError) as error:
                    roles[name] = error if isinstance(error, ValueError) else ValueError('角色暂不可读，请在原CLI核验')
        merge(scope, roles)

    # Same order as the pinned Config loader within our explicitly declared
    # user/project roots. Do not discover ancestors or inherit remote settings.
    configs('user', user, ('config.json', 'opencode.json', 'opencode.jsonc'))
    configs('project', root, ('opencode.json', 'opencode.jsonc'))
    markdown('user', user)
    configs('project', root / '.opencode', ('opencode.json', 'opencode.jsonc'))
    markdown('project', root / '.opencode')
    return entries


def select_agent(name, entries):
    if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*', name) or name in {'build', 'plan'}:
        raise ValueError('Agent名称未适配，请使用独立自定义角色定义')
    item = entries.get(name)
    if item is None:
        raise ValueError('未找到Agent定义；请刷新角色目录，不继承整个CLI配置')
    meta = item[1]
    if isinstance(meta, ValueError):
        raise meta
    if meta.get('mode') not in (None, 'primary', 'all') or meta.get('hidden') or meta.get('disable'):
        raise ValueError('命令引用的Agent不是可直接调用的主角色；子任务尚未适配')
    supported = {'prompt', 'description', 'mode', 'temperature', 'top_p', 'steps', 'color', 'hidden', 'disable'}
    if set(meta) - supported:
        raise ValueError('Agent自带模型、权限、工具或其他配置，不能覆盖看板设置；请在原CLI中使用')
    if not isinstance(meta.get('prompt', ''), str) or not isinstance(meta.get('description', ''), str):
        raise ValueError('Agent的prompt或description必须是文字，请先在来源定义中调整')
    if re.search(r'\{(?:file|env):', meta.get('prompt', '')):
        raise ValueError('角色包含文件或环境变量替换，暂不自动展开；请使用内联角色说明')
    return {'mode': 'primary', 'prompt': meta.get('prompt', ''),
            **{key: value for key, value in meta.items() if key in {'description', 'temperature', 'top_p', 'steps', 'color'}}}


def agent_options(user, workspace):
    entries = agent_definitions(user, workspace)
    items = []
    for name, (scope, _role) in sorted(entries.items()):
        item = {'id': name, 'name': name, 'description': '', 'scope': scope, 'enabled': True}
        try:
            item['description'] = select_agent(name, entries).get('description', '')
        except ValueError as error:
            item.update(enabled=False, reason=str(error))
        items.append(item)
    return {'supported': True, 'agents': items,
            'note': '只读当前工程根目录和用户目录的Markdown及1.x JSON/JSONC角色；选择不发送消息，下次发送生效。模型与权限仍由看板设置，规划使用内置角色。'}
