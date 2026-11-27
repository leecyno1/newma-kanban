"""Stable per-card Qoder profiles, sharing only the existing login directory."""
from __future__ import annotations

import json
import os
import re
import stat
from pathlib import Path
from uuid import NAMESPACE_URL, UUID, uuid5


def _runtime_paths(profile, session_id):
    try:
        if str(UUID(session_id)) != session_id:
            return None
        root = Path(profile).resolve(strict=True)
        projects = root / 'projects'
        if not projects.exists():
            return []
        if projects.is_symlink() or not projects.is_dir():
            return None
        paths = list(projects.glob('*/' + session_id + '.jsonl'))
        if len(paths) > 1 or any(p.is_symlink() or p.parent.is_symlink() or not p.resolve().is_relative_to(root) for p in paths):
            return None
        return paths
    except (OSError, ValueError, TypeError, AttributeError, RuntimeError):
        return None


def _runtime_open(path):
    if not hasattr(os, 'O_NOFOLLOW'):
        return None
    fd = None
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        meta = os.fstat(fd)
        if not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1:
            os.close(fd)
            return None
        return os.fdopen(fd, 'rb'), meta
    except OSError:
        if fd is not None:
            os.close(fd)
        return None


def runtime_marker(profile, session_id):
    """Remember the pre-turn boundary; never use an older record as a new one."""
    paths = _runtime_paths(profile, session_id)
    if paths is None:
        return None
    if not paths:
        return ()
    opened = _runtime_open(paths[0])
    if not opened:
        return None
    stream, meta = opened
    with stream:
        if meta.st_size:
            stream.seek(-1, os.SEEK_END)
            if stream.read(1) != b'\n':
                return None
    return meta.st_dev, meta.st_ino, meta.st_size


def runtime_config(profile, session_id, marker):
    """Return only validated CLI metadata appended after the captured boundary."""
    if marker is None:
        return None
    paths = _runtime_paths(profile, session_id)
    if not paths or len(paths) != 1:
        return None
    opened = _runtime_open(paths[0])
    if not opened:
        return None
    stream, meta = opened
    with stream:
        if marker and (meta.st_dev, meta.st_ino) != marker[:2]:
            return None
        offset = marker[2] if marker else 0
        if meta.st_size < offset:
            return None
        stream.seek(offset)
        data = stream.read(262144)
    lines = data.split(b'\n')[:-1]
    result = None
    for line in lines:
        try:
            row = json.loads(line)
        except (ValueError, UnicodeError, RecursionError):
            continue
        if not isinstance(row, dict) or row.get('type') != 'runtime-config' or row.get('sessionId') != session_id:
            continue
        observed = {}
        for source, target in (('model', 'model'), ('reasoningEffort', 'effort')):
            value = row.get(source)
            if isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/+\[\]-]{0,127}', value):
                observed[target] = value
        result = observed or None
    return result


class QoderProfileFactory:
    def __init__(self, base, auth_dir):
        self.base, self.auth_dir = Path(base).resolve(), Path(auth_dir).resolve()
        if not self.base.is_dir() or not self.auth_dir.is_dir():
            raise ValueError('Qoder 隔离目录或登录态不可用')

    def __call__(self, scope, workspace, session_id, resume):
        try:
            if str(UUID(session_id)) != session_id:
                raise ValueError
        except (ValueError, TypeError, AttributeError):
            raise ValueError('Qoder 会话身份无效') from None
        profile = self.base / str(uuid5(NAMESPACE_URL, json.dumps(scope, ensure_ascii=False)))
        if not profile.exists() and not profile.is_symlink():
            if resume:
                raise ValueError('Qoder 原会话隔离目录不存在')
            profile.mkdir(mode=0o700)
            (profile / '.auth').symlink_to(self.auth_dir, target_is_directory=True)
        if profile.is_symlink() or not profile.is_dir() or profile.resolve().parent != self.base:
            raise ValueError('Qoder 隔离目录身份无效')
        link = profile / '.auth'
        if not link.is_symlink() or link.resolve() != self.auth_dir:
            raise ValueError('Qoder 登录态链接不匹配')
        matches = list((profile / 'projects').glob('*/' + session_id + '.jsonl'))
        if not resume:
            if matches:
                raise ValueError('Qoder 新会话身份已存在')
            return profile
        if len(matches) != 1 or matches[0].is_symlink() or not matches[0].resolve().is_relative_to(profile):
            raise ValueError('Qoder 原会话记录不存在或身份不唯一')
        with matches[0].open('rb') as stream:
            for line in stream.read(262144).splitlines():
                try:
                    row = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if isinstance(row, dict) and row.get('sessionId') == session_id and row.get('cwd'):
                    if Path(row['cwd']).resolve() != Path(workspace).resolve():
                        raise ValueError('Qoder 原会话工程不一致')
                    return profile
        raise ValueError('Qoder 原会话缺少可核验的工程身份')


class QoderSourceProfile:
    """Validate an explicitly selected original profile without copying its history."""
    def __init__(self, root):
        self.root = Path(root).resolve(strict=True)
        if not self.root.is_dir():
            raise ValueError('Qoder 原会话配置目录不可用')

    def __call__(self, workspace, session_id):
        paths = _runtime_paths(self.root, session_id)
        if not paths or len(paths) != 1:
            raise ValueError('Qoder 原会话记录不存在或身份不唯一')
        opened = _runtime_open(paths[0])
        if not opened:
            raise ValueError('Qoder 原会话记录无法安全核验')
        stream, _ = opened
        with stream:
            lines = stream.read(262144).split(b'\n')[:-1]
        workspaces = set()
        for line in lines:
            try:
                row = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if isinstance(row, dict) and row.get('sessionId') == session_id and isinstance(row.get('cwd'), str) and row['cwd']:
                workspaces.add(str(Path(row['cwd']).resolve()))
        if not workspaces:
            raise ValueError('Qoder 原会话缺少可核验的工程身份')
        if workspaces != {str(Path(workspace).resolve())}:
            raise ValueError('Qoder 原会话工程不一致')
        return self.root
