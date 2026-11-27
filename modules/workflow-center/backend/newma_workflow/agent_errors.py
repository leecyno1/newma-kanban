class TaskStoreError(Exception):
    """Base error for durable Agent task operations."""


class TaskNotFoundError(TaskStoreError):
    """Raised when an Agent task does not exist."""


class InvalidTaskStateError(TaskStoreError):
    """Raised when an event is incompatible with the current task state."""


