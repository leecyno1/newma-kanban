"""Read Codex installation metadata and its own paginated model catalog."""
import json
import re
from pathlib import Path


def installation_version(binary):
    path = Path(binary).resolve()
    # npm and desktop bundles carry package metadata; no CLI/auth invocation.
    for parent in list(path.parents)[:3]:
        for name in ('package.json', 'codex-package.json'):
            try:
                data = json.loads((parent / name).read_text())
                if name == 'codex-package.json' or data.get('name') == '@openai/codex':
                    return data.get('version', '')
            except (OSError, ValueError):
                pass
    match = re.search(r'/Cellar/codex/([^/]+)/', str(path))
    return match[1] if match else ''


def select_codex_binary(candidates):
    """Keep custom PATH wrappers; prefer newer stable packaged installs."""
    if not candidates:
        return None
    versions = [(binary, re.fullmatch(r'(\d+)\.(\d+)\.(\d+)(.*)', installation_version(binary)))
                for binary in dict.fromkeys(candidates)]
    if versions[0][1] is None:
        return candidates[0]
    stable = [(binary, tuple(map(int, match.groups()[:3]))) for binary, match in versions
              if match and not match[4]]
    return max(stable, key=lambda row: row[1])[0] if stable else candidates[0]


async def read_codex_models(connection):
    await connection.start()
    models, cursors = {}, set()
    cursor = None
    while True:
        params = {'limit': 100, 'includeHidden': False}
        if cursor:
            params['cursor'] = cursor
        result = await connection.request('model/list', params)
        for item in result.get('data', []):
            model = item.get('model')
            if not model or item.get('hidden'):
                continue
            models[model] = {'id': model, 'label': item.get('displayName') or model,
                             'isDefault': bool(item.get('isDefault'))}
            if item.get('supportedReasoningEfforts'):
                models[model].update(
                    reasoningEfforts=[{'id': effort['reasoningEffort'], 'description': effort.get('description', '')}
                                      for effort in item['supportedReasoningEfforts'] if effort.get('reasoningEffort')],
                    defaultReasoningEffort=item.get('defaultReasoningEffort'))
        cursor = result.get('nextCursor')
        if not cursor:
            return list(models.values())
        if cursor in cursors:
            raise ValueError('Codex 模型目录分页异常')
        cursors.add(cursor)
