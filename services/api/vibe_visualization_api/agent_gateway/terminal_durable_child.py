"""Wait inside an isolated tmux pane; exec the original argv only after display approval."""
import os
from pathlib import Path
import sys


if __name__ == "__main__":
    gate, waiting = Path(sys.argv[1]), Path(sys.argv[2])
    # Keeping both FIFO ends open avoids EOF while no Gateway is connected.
    descriptor = os.open(gate, os.O_RDWR)
    waiting.touch(mode=0o600)
    ready = os.read(descriptor, 1)
    os.close(descriptor)
    gate.unlink(missing_ok=True)
    waiting.unlink(missing_ok=True)
    if ready == b"1":
        os.execvpe(sys.argv[3], sys.argv[3:], os.environ)
