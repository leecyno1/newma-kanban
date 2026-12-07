import asyncio
import os
import shutil
import socket
import subprocess

import pytest

from newma_workflow.workflow_runtime.local_sessions import opencode_connection as connection


def test_database_peer_requires_the_server_socket_and_exact_database(tmp_path, monkeypatch):
    database = tmp_path / "opencode.db"
    database.touch()
    stat = database.stat()
    peer = b"127.0.0.1:1234->127.0.0.1:4321"
    peer_rows = b"p77\0copencode\0\nf12\0n" + peer + b"\0\n"
    file_rows = f"p77\0\nf3\0tREG\0D0x{stat.st_dev:x}\0i{stat.st_ino}\0n{database}\0\n".encode()
    def listing(args, **kwargs):
        if "-p" in args:
            assert args[-1] == "77"
            return subprocess.CompletedProcess(args, 0, file_rows)
        return subprocess.CompletedProcess(args, 0, peer_rows)
    monkeypatch.setattr(subprocess, "run", listing)
    verify = lambda: connection.verify_database_peer(("127.0.0.1", 4321), ("127.0.0.1", 1234), database)
    verify()
    file_rows += b"f4\0tREG\0D0x1\0i11\0n/elsewhere/opencode.db\0\n"
    with pytest.raises(ValueError):
        verify()
    peer_rows = peer_rows.replace(peer, b"127.0.0.1:4321->127.0.0.1:1234")
    with pytest.raises(ValueError):
        verify()


def test_failed_database_proof_closes_the_connection_before_http_headers(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    database = tmp_path / "opencode.db"
    database.touch()
    bind = connection.database_connection_hook(database)
    request = SimpleNamespace(extensions={})
    asyncio.run(bind(request))
    stream = SimpleNamespace(get_extra_info=lambda _: ("127.0.0.1", 1234), aclose=AsyncMock())
    def unavailable(*args):
        raise FileNotFoundError("no local process evidence")
    monkeypatch.setattr(connection, "verify_database_peer", unavailable)
    with pytest.raises(ValueError, match="数据目录"):
        asyncio.run(request.extensions["trace"]("connection.connect_tcp.complete", {"return_value": stream}))
    stream.aclose.assert_awaited_once()
    other = tmp_path / "new.db"
    other.touch()
    monkeypatch.setattr(connection, "verify_database_peer", lambda *_: os.replace(other, database))
    with pytest.raises(ValueError, match="数据目录"):
        asyncio.run(request.extensions["trace"]("connection.connect_tcp.complete", {"return_value": stream}))
    assert stream.aclose.await_count == 2
    with pytest.raises(ValueError, match="更换"):
        asyncio.run(bind(request))


@pytest.mark.skipif(shutil.which("lsof") is None, reason="requires OS socket and file inspection with lsof")
def test_established_peer_proves_only_the_open_database(tmp_path):
    database = tmp_path / "project A" / "opencode.db"
    other = tmp_path / "project B" / database.name
    for path in (database, other):
        path.parent.mkdir()
        path.touch()
    with database.open("rb"), socket.create_server(("127.0.0.1", 0)) as listener:
        with socket.create_connection(listener.getsockname(), timeout=5) as client:
            peer, _ = listener.accept()
            with peer:
                connection.verify_database_peer(client.getsockname(), peer.getsockname(), database)
                with pytest.raises(ValueError, match="数据库与当前看板不匹配"):
                    connection.verify_database_peer(client.getsockname(), peer.getsockname(), other)


def test_new_socket_can_be_accepted_after_the_first_lookup(tmp_path, monkeypatch):
    db = tmp_path / "opencode.db"
    db.touch()
    st = db.stat()
    client = {"n": "127.0.0.1:4321->127.0.0.1:1234"}
    server = {"n": "127.0.0.1:1234->127.0.0.1:4321"}
    snapshots = iter([[(os.getpid(), client)], [(os.getpid(), client), (2, server)]])
    def files(*filters):
        if filters == ("-p", "2"):
            return [(2, {"n": str(db), "t": "REG", "D": hex(st.st_dev), "i": str(st.st_ino)})]
        assert filters == ("-iTCP:1234", "-sTCP:ESTABLISHED")
        return next(snapshots)
    monkeypatch.setattr(connection, "_files", files)
    connection.verify_database_peer(("127.0.0.1", 4321), ("127.0.0.1", 1234), db)


def test_unaccepted_socket_times_out_without_reading_any_database(tmp_path, monkeypatch):
    from unittest.mock import Mock

    clock = Mock()
    clock.monotonic.side_effect = [0.0, 0.0, 2.1]
    monkeypatch.setattr(connection, "time", clock)
    client = {"n": "127.0.0.1:4321->127.0.0.1:1234"}
    files = Mock(return_value=[(os.getpid(), client)])
    monkeypatch.setattr(connection, "_files", files)
    with pytest.raises(ValueError, match="数据库与当前看板不匹配"):
        connection.verify_database_peer(("127.0.0.1", 4321), ("127.0.0.1", 1234), tmp_path / "opencode.db")
    assert [call.args for call in files.call_args_list] == [("-iTCP:1234", "-sTCP:ESTABLISHED")] * 2
    clock.sleep.assert_called_once()
