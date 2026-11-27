"""Cancellation of one process launched by this connector, never PID discovery."""
import threading


class ReplyStopped(Exception):
    pass


class ReplyProcess:
    def __init__(self):
        self.lock = threading.Lock()
        self.process = None
        self.requested = False
        self.signalled = False

    def stop(self):
        with self.lock:
            self.requested = True
            self._signal()

    def attach(self, process):
        with self.lock:
            self.process = process
            if self.requested:
                self._signal()

    def _signal(self):
        if self.process is not None and not self.signalled and self.process.poll() is None:
            # Popen checks its own child identity. Never kill by an arbitrary
            # session PID or signal the user's existing IDE/process group.
            self.process.terminate()
            self.signalled = True

    def before_start(self):
        with self.lock:
            if self.requested:
                raise ReplyStopped()

    def check_exit(self):
        with self.lock:
            if self.signalled and self.process.returncode:
                raise ReplyStopped()
