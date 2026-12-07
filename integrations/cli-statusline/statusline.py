"""Expose a local, read-only Newma history link in Codex and Claude Code."""

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlencode, urlsplit
from uuid import UUID


URI = "ui://newma/statusline"
LABEL = "Newma 看板"
TOOL = {
    "name": "statusline",
    "title": LABEL,
    "description": "Show a local, read-only Newma session link in the Codex footer.",
    "inputSchema": {"type": "object", "properties": {}},
    "_meta": {"openai/ui": {"entrypoints": [{"type": "statusline", "resourceUri": URI}]}},
}


def local_origin(value):
    parsed = urlsplit(value)
    if (parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "::1"}
            or parsed.netloc not in {f"127.0.0.1:{parsed.port}", f"[::1]:{parsed.port}"}
            or not parsed.port or parsed.path not in {"", "/"} or parsed.query or parsed.fragment):
        raise ValueError("Use an explicit loopback HTTP address and port")
    return f"http://{parsed.netloc}"


def session_link(tool, state, origin):
    try:
        if tool == "codex":
            thread = state["thread"]
            native_id, cwd = thread["id"], thread["workspace"]["cwd"]
            store = Path(os.environ["CODEX_HOME"])
        else:
            native_id, cwd = state["session_id"], state["workspace"]["project_dir"]
            store = Path(state["transcript_path"])
            if store.name != f"{native_id}.jsonl":
                return None
        project = Path(cwd)
        if str(UUID(native_id)) != native_id or not store.is_absolute() or not project.is_absolute():
            return None
        identity = b"\0".join((tool.encode(), os.fsencode(store.resolve()), os.fsencode(project.resolve())))
    except (KeyError, TypeError, ValueError, AttributeError, OSError, RuntimeError):
        return None
    location = urlencode({"tool": tool, "session": native_id, "scope": hashlib.sha256(identity).hexdigest()})
    return f"{origin}/mod-runtime/workflow-center/?workspace=sessions&source=local&view=statusline#{location}"


def respond(method, params, origin):
    if method == "initialize":
        return {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}, "resources": {}},
                "serverInfo": {"name": "newma-statusline", "version": "1.0"}}
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": [TOOL]}
    if method == "resources/list":
        return {"resources": [{"name": LABEL, "uri": URI, "mimeType": "application/json"}]}
    if method == "resources/templates/list":
        return {"resourceTemplates": []}
    if method == "resources/read" and params.get("uri") == URI:
        state = params.get("_meta", {}).get("com.openai/codex-statusline-state", {})
        url = session_link("codex", state, origin)
        tree = {"type": "link", "props": {"href": url}, "children": [LABEL]} if url else None
        return {"contents": [{"uri": URI, "mimeType": "application/json", "text": json.dumps(tree)}]}
    raise KeyError(method)


def serve_mcp(origin):
    for line in sys.stdin.buffer:
        reply = {"jsonrpc": "2.0", "id": None}
        try:
            request = json.loads(line)
            if not isinstance(request, dict) or not isinstance(request.get("method"), str):
                reply["error"] = {"code": -32600, "message": "Invalid request"}
            elif "id" not in request:
                continue
            else:
                reply["id"] = request["id"]
                reply["result"] = respond(request["method"], request.get("params", {}), origin)
        except (json.JSONDecodeError, UnicodeError):
            reply["error"] = {"code": -32700, "message": "Parse error"}
        except KeyError:
            reply["error"] = {"code": -32601, "message": "Method not found"}
        except (TypeError, ValueError, AttributeError):
            reply["error"] = {"code": -32602, "message": "Invalid parameters"}
        print(json.dumps(reply), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tool", choices=("codex", "claude"))
    parser.add_argument("origin", type=local_origin)
    args = parser.parse_args()
    if args.tool == "codex":
        serve_mcp(args.origin)
        return
    try:
        state = json.load(sys.stdin)
    except (ValueError, UnicodeError):
        return
    if url := session_link("claude", state, args.origin):
        print(f"\x1b]8;;{url}\a{LABEL}\x1b]8;;\a")


if __name__ == "__main__":
    main()
