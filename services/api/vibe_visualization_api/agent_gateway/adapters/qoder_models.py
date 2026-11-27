"""Discover Qoder model capabilities without sending a prompt or exposing account data."""
from __future__ import annotations

import asyncio
import json
import os
import re
import tempfile
from pathlib import Path
from uuid import uuid4

from .qoder_interactive import QoderInteractiveProcess

_MODEL = re.compile(r'[A-Za-z0-9][A-Za-z0-9._:/+\[\]-]{0,127}')
_EFFORT = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,39}')


def project_models(payload):
    rows = payload.get('models') if isinstance(payload, dict) else None
    if not isinstance(rows, list):
        return []
    valid = []
    for row in rows:
        if not isinstance(row, dict) or row.get('isEnabled') is not True:
            continue
        name, value = row.get('displayName'), row.get('value')
        if not all(isinstance(s, str) and _MODEL.fullmatch(s) for s in (name, value)):
            continue
        efforts = row.get('efforts') if isinstance(row.get('efforts'), list) else []
        efforts = list(dict.fromkeys(e for e in efforts if isinstance(e, str) and _EFFORT.fullmatch(e)))
        valid.append((name, value, efforts))
    result = []
    for index, (name, value, efforts) in enumerate(valid):
        if any({name, value} & {other[0], other[1]} for i, other in enumerate(valid) if i != index):
            continue
        result.append({'id': name, 'label': name, 'resolvedModel': value,
                       'reasoningEfforts': [{'id': effort} for effort in efforts]})
    return result


async def discover_models(binary, auth_dir):
    """Use a disposable CLI profile, sharing only the already configured login."""
    auth = Path(auth_dir).resolve(strict=True)
    if not auth.is_dir():
        raise ValueError('Qoder 登录态不可用')
    with tempfile.TemporaryDirectory(prefix='newma-qoder-capabilities-') as temporary:
        root = Path(temporary)
        home, workspace = root / 'home', root / 'workspace'
        config = home / '.qoder'
        config.mkdir(parents=True, mode=0o700)
        workspace.mkdir()
        (config / '.auth').symlink_to(auth, target_is_directory=True)
        session_id = str(uuid4())
        runner = QoderInteractiveProcess(binary, workspace, config, session_id, editable=False,
                                         environment={**os.environ, 'HOME': str(home)})
        command = runner.command()
        command[command.index('--tools') + 1] = ''
        runner.process = await asyncio.create_subprocess_exec(*command, cwd=workspace, env=runner.environment,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            start_new_session=True, limit=8 * 1024 * 1024)
        try:
            request_id = str(uuid4())
            await runner.send({'type': 'control_request', 'request_id': request_id, 'request': {'subtype': 'initialize'}})

            async def response():
                while line := await runner.process.stdout.readline():
                    row = json.loads(line)
                    if not isinstance(row, dict):
                        raise ValueError('Qoder 模型发现响应无效')
                    if row.get('type') == 'system' and row.get('subtype') == 'init':
                        if (row.get('session_id') or row.get('sessionId')) != session_id:
                            raise ValueError('Qoder 模型发现会话身份不一致')
                        continue
                    if row.get('type') == 'system' and row.get('subtype') == 'artifacts_update':
                        continue
                    reply = row.get('response')
                    if row.get('type') == 'control_response' and isinstance(reply, dict) and reply.get('request_id') == request_id:
                        if reply.get('subtype') != 'success':
                            raise ValueError('Qoder 模型发现失败')
                        return project_models(reply.get('response'))
                    raise ValueError('Qoder 模型发现响应无法验证')
                raise ValueError('Qoder 模型发现连接关闭')
            return await asyncio.wait_for(response(), 15)
        finally:
            runner.closed = True
            await runner.close()
