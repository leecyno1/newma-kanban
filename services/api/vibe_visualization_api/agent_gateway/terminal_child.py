"""Acquire a controlling TTY outside the API process, then exec shell or Agent."""
import os
import sys

if __name__ == "__main__":
    os.login_tty(0)
    if sys.argv[1] == "--exec-ready":
        descriptor = int(sys.argv[2])
        ready = os.read(descriptor, 1)
        os.close(descriptor)
        if ready != b"1":
            sys.exit(0)
        os.execvpe(sys.argv[3], sys.argv[3:], os.environ)
    shell = sys.argv[1]
    # Do not run the user's startup scripts or persist shell history.
    args = [shell, "-f", "-i"] if shell.endswith("zsh") else [shell, "--noprofile", "--norc", "-i"]
    os.execvpe(shell, args, os.environ)
