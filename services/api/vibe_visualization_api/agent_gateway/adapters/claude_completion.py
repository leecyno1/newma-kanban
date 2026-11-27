"""Compatibility exports; preserve Claude's existing receipt table."""
from .native_completion import NativeCompletionStore as ClaudeCompletionStore
from .native_completion import read_completion
from .native_completion import verify_received_completion as verify_claude_completion
