"""Claude's own initialization catalog, including configured alias mappings."""

import json
from pathlib import Path


def model_picker_settings(environment):
    """Keep the user's model menu without loading hooks, plugins or permissions."""
    root = Path(environment.get('CLAUDE_CONFIG_DIR') or Path.home() / '.claude')
    try:
        settings = json.loads((root / 'settings.json').read_text())
    except (OSError, ValueError):
        return {}
    picker = settings.get('modelPicker')
    if not isinstance(picker, dict):
        return {}
    result = {}
    if isinstance(picker.get('replaceBuiltInOptions'), bool):
        result['replaceBuiltInOptions'] = picker['replaceBuiltInOptions']
    if isinstance(picker.get('options'), list):
        result['options'] = [
            {key: item[key] for key in ('model', 'label', 'description') if isinstance(item.get(key), str)}
            for item in picker['options']
            if isinstance(item, dict) and isinstance(item.get('model'), str) and item['model'].strip()
        ]
    return {'modelPicker': result} if result else {}


async def read_claude_models(connection):
    result = await connection.start()  # No user message, generation, or tool call.
    models = {}
    for item in result.get('models', []):
        model = item.get('value')
        if not model:
            continue
        detail = {'id': model, 'label': item.get('displayName') or model,
                  'isDefault': model == 'default'}
        if item.get('resolvedModel'):
            detail['resolvedModel'] = item['resolvedModel']
        if item.get('supportsEffort') and item.get('supportedEffortLevels'):
            detail['reasoningEfforts'] = [{'id': effort} for effort in item['supportedEffortLevels']]
        models[model] = detail
    return list(models.values())
