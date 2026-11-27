"""Recognize a single terminal apply_patch invocation; never execute or scan files."""
from pathlib import PurePath
import shlex


def command_patch(command):
    try:
        args = shlex.split(command)
        if len(args) == 3 and PurePath(args[0]).name in {"sh", "bash", "zsh"} and args[1] in {"-c", "-lc"}:
            args = shlex.split(args[2])
    except ValueError:
        return []
    if len(args) != 2 or PurePath(args[0]).name != "apply_patch":
        return []
    patch = args[1]
    if not patch.startswith("*** Begin Patch\n") or not patch.rstrip().endswith("*** End Patch"):
        return []
    changes = []
    for line in patch.splitlines()[1:]:
        header = next(((prefix, kind) for prefix, kind in [
            ("*** Add File: ", "add"), ("*** Update File: ", "update"), ("*** Delete File: ", "delete")]
            if line.startswith(prefix)), None)
        if header:
            changes.append({"path": line[len(header[0]):], "kind": header[1], "diff": ""})
        elif line.startswith("*** Move to: ") and changes:
            changes[-1]["movePath"] = line[len("*** Move to: "):]
        elif line not in {"*** End Patch", "*** End of File"} and changes:
            changes[-1]["diff"] = (changes[-1]["diff"] + line + "\n")[:128000]
    return changes
