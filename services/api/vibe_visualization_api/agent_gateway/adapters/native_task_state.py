"""Public TaskCreate/Get/Update/List result state shared by Claude and Qoder."""

import json
from pathlib import Path
from uuid import UUID

TASK_TOOLS = ('TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList')
STATUSES = {'pending', 'in_progress', 'completed'}


def read_owned_tasks(config_root, session_id, *, skip_internal=False):
    """Read one UUID's native list without discovering other sessions or writing it.

    Missing is unknown; an existing empty directory is an empty snapshot.
    Qoder's public list excludes hidden files and metadata._internal tasks.
    """
    if str(UUID(session_id)) != session_id:
        raise ValueError('Invalid owned session identity')
    root = Path(config_root).resolve() / 'tasks'
    directory = root / session_id
    if root.is_symlink() or directory.is_symlink():
        raise ValueError('Native task list must not redirect to another session')
    try:
        files = [p for p in directory.iterdir() if p.suffix == '.json'
                 and (not skip_internal or not p.name.startswith('.'))]
    except FileNotFoundError:
        return None
    if len(files) > 1000:
        raise ValueError('Native task list is too large for an initial snapshot')
    tasks = []
    for path in sorted(files, key=lambda p: (len(p.stem), p.stem)):
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 262144:
            raise ValueError('Native task file is unavailable')
        value = json.loads(path.read_text())
        entry = task_entry(value)
        if not entry or entry[0] != path.stem:
            raise ValueError('Native task record identity or status is unavailable')
        metadata = value.get('metadata')
        marker = metadata.get('_internal') if isinstance(metadata, dict) else None
        if skip_internal and marker is not None and marker is not False and marker != 0 and marker != '':
            continue
        tasks.append({'id': entry[0], 'subject': entry[1]['content'], 'status': entry[1]['status']})
    return tasks


def task_entry(value, *, created=False):
    if not isinstance(value, dict):
        return None
    key, subject = value.get('id'), value.get('subject')
    # TaskCreate has no status field; confirmed creation means pending.
    status = value.get('status', 'pending' if created else None)
    if (not isinstance(key, str) or not key or not isinstance(subject, str) or not subject.strip()
            or not isinstance(status, str) or status not in STATUSES):
        return None
    return key, {'content': subject, 'status': status}


def apply_task_result(tasks, tool, inputs, result):
    """Return a complete next state only after validating the native receipt."""
    next_tasks = dict(tasks)
    if tool == 'TaskList':
        listed = result.get('tasks')
        if not isinstance(listed, list):
            return None
        entries = [task_entry(t) for t in listed]
        if any(t is None for t in entries) or len({t[0] for t in entries}) != len(entries):
            return None
        return dict(entries)
    key = inputs.get('taskId')
    if tool != 'TaskCreate' and (not isinstance(key, str) or not key):
        return None
    if tool in {'TaskCreate', 'TaskGet'}:
        entry = task_entry(result.get('task'), created=tool == 'TaskCreate')
        if tool == 'TaskGet' and result.get('task', False) is None:
            if key not in tasks:
                return None
            next_tasks.pop(key)
        elif entry and (tool == 'TaskCreate' or entry[0] == key):
            next_tasks[entry[0]] = entry[1]
        else:
            return None
    elif tool == 'TaskUpdate':
        fields = result.get('updatedFields')
        if result.get('success') is not True or result.get('taskId') != key or not isinstance(fields, list) or key not in tasks:
            return None
        changed = dict(tasks[key])
        if 'deleted' in fields and inputs.get('status') == 'deleted':
            next_tasks.pop(key)
        else:
            if 'subject' in fields:
                subject = inputs.get('subject')
                if not isinstance(subject, str) or not subject.strip():
                    return None
                changed['content'] = subject
            if 'status' in fields:
                change = result.get('statusChange')
                status = change.get('to') if isinstance(change, dict) else None
                if not isinstance(status, str) or status not in STATUSES:
                    return None
                changed['status'] = status
            next_tasks[key] = changed
    else:
        return None
    return next_tasks
