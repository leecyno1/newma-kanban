"""Bind authenticated local OpenCode HTTP connections to the selected SQLite store."""
import asyncio
import os
import subprocess
import time
from pathlib import Path


def _files(*filters):
    # NUL-delimited fields keep path punctuation and newlines unambiguous.
    result = subprocess.run(["lsof", "-nP", "-w", "-F0pftDin", "-a", *filters],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=4, check=True)
    pid = None
    record = {}
    for field in result.stdout.split(b"\0"):
        field = field.lstrip(b"\n")
        if not field:
            continue
        tag, value = chr(field[0]), os.fsdecode(field[1:])
        if tag in {"f", "p"}:
            if record:
                yield pid, record
            record = {}
        if tag == "p":
            pid = int(value)
        else:
            record[tag] = value
    if record:
        yield pid, record


def _endpoint(addr):
    host, port = addr[:2]
    return f"[{host}]:{port}" if ":" in host else f"{host}:{port}"


def verify_database_peer(client_addr, server_addr, database):
    """Verify the server end of this established socket, not just its listening port."""
    peer = _endpoint(server_addr) + "->" + _endpoint(client_addr)
    client = _endpoint(client_addr) + "->" + _endpoint(server_addr)
    deadline = time.monotonic() + 2
    delay = 0.05
    while True:
        sockets = list(_files("-iTCP:" + str(server_addr[1]), "-sTCP:ESTABLISHED"))
        owners = {pid for pid, row in sockets if row.get("n") == peer}
        remaining = deadline - time.monotonic()
        # Linux may defer accept. Wait only while our own end of this exact TCP connection exists.
        if owners or remaining <= 0 or not any(pid == os.getpid() and row.get("n") == client for pid, row in sockets):
            break
        time.sleep(min(delay, remaining))
        delay = min(delay * 2, 0.4)
    if len(owners) == 1:
        expected = database.stat()
        identities = set()
        for _, row in _files("-p", str(owners.pop())):
            name = row.get("n", "")
            if row.get("t") == "REG" and Path(name).name in {"opencode.db", "opencode-local.db"}:
                identities.add((int(row["D"], 16), int(row["i"])))
        if identities == {(expected.st_dev, expected.st_ino)}:
            return
    raise ValueError("原 OpenCode 服务打开的数据库与当前看板不匹配")


def database_connection_hook(database):
    """httpcore invokes connect_tcp.complete before sending HTTP headers on every new connection."""
    bound = database.stat()

    def verify_bound_file():
        if not os.path.samestat(bound, database.stat()):
            raise ValueError("原 OpenCode 数据库文件已更换，请重载看板服务后核验")

    async def trace(event, info):
        if event != "connection.connect_tcp.complete":
            return
        stream = info["return_value"]
        try:
            await asyncio.to_thread(verify_database_peer, stream.get_extra_info("client_addr"),
                                    stream.get_extra_info("server_addr"), database)
            verify_bound_file()
        except (ValueError, OSError, KeyError, TypeError, subprocess.SubprocessError) as error:
            await stream.aclose()
            raise ValueError("无法核实原 OpenCode 服务的数据目录，请检查服务地址和当前数据库") from error

    async def bind(request):
        verify_bound_file()
        request.extensions["trace"] = trace
    return bind
