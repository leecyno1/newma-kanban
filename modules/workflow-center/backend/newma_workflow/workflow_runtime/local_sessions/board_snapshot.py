"""Optional wire representation; the canonical board state stays unchanged."""


def compact_board(snapshot):
    return {**snapshot, 'sessionEncoding': 'references-v1', 'tasks': [
        {**task, 'session': task['session']['id'] if task.get('session') else None}
        for task in snapshot['tasks']
    ]}
