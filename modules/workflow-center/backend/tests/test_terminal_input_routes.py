"""Terminal presentation codec contract; no Gateway implementation is copied."""
import asyncio
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.terminal_routes import install_terminal_routes
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


import pytest


def test_silent_native_metadata_stream_does_not_repaint_or_advance_output_and_pauses_with_display():
    store = TaskStore()
    card = store.create({"title": "Silent native observation", "tool": "claude"}, "native-metadata-route")
    snapshots, writes = [], []

    class Terminal:
        id, status, seq, version, writer = "observed-terminal", "running", 0, 0, None
        changed = asyncio.Event()
        observation = None

        def info(self):
            return {"nativeSessionEvents": True, **({"nativeSession": self.observation} if self.observation else {})}

        def claim(self, client_id):
            self.writer = client_id

        def detach(self, client_id):
            if self.writer == client_id:
                self.writer = None

        def snapshot(self, after, client_id):
            snapshots.append(after)
            return {"type": "output", "id": self.id, "seq": 0, "data": "", "writer": self.writer == client_id, **self.info()}

        async def write(self, client_id, data):
            writes.append(data)

    terminal = Terminal()
    manager = SimpleNamespace(supported=True, get=lambda key, tid: terminal)
    app = FastAPI()
    install_terminal_routes(app, manager, {"project": {"editable": True, "workspace": "/synthetic"}}, store, "synthetic-token")
    url = f"/api/local-sessions/tasks/{card['id']}/terminals/{terminal.id}/stream?targetId=project"
    with TestClient(app) as client, client.websocket_connect(url, headers={"Origin": "http://testserver"}) as socket:
        socket.send_json({"token": "synthetic-token"})
        assert socket.receive_json()["type"] == "output"
        owner = terminal.writer
        observation = {"nativeId": "original", "cwd": "/synthetic", "model": "chosen-model", "observedAt": 2}
        terminal.observation = observation
        client.portal.call(asyncio.sleep, 1)
        socket.send_json({"type": "ping", "id": 1})
        assert socket.receive_json() == {"type": "nativeSession", "id": terminal.id, "nativeSession": observation, "displayId": 0}
        assert socket.receive_json() == {"type": "pong", "id": 1}
        assert snapshots == [0] and terminal.version == 0 and terminal.seq == 0
        socket.send_json({"type": "display", "active": False, "id": 1})
        socket.send_json({"type": "ping", "id": 2})
        assert socket.receive_json() == {"type": "pong", "id": 2}
        terminal.observation = {**observation, "model": "while-hidden", "observedAt": 3}
        client.portal.call(asyncio.sleep, 1)
        socket.send_json({"type": "ping", "id": 3})
        assert socket.receive_json() == {"type": "pong", "id": 3}
        socket.send_json({"type": "display", "active": True, "id": 2, "after": 0})
        resumed = socket.receive_json()
        assert resumed["type"] == "output" and resumed["displayId"] == 2 and resumed["nativeSession"] == terminal.observation
        assert snapshots == [0, 0] and writes == [] and terminal.writer == owner
        async def move_to_another_card():
            terminal.scope = ("followed-card", "project")
            terminal.writer = None
            terminal.version += 1
            terminal.changed.set()
        client.portal.call(move_to_another_card)
        socket.send_json({"type": "input", "seq": 1, "data": "OLD_CARD_MUST_NOT_WRITE"})
        assert socket.receive_json()["type"] == "error"
        assert writes == [] and terminal.status == "running"
    assert terminal.writer is None
    store.close()


@pytest.mark.parametrize("exited", [False, True])
def test_paused_display_stops_snapshots_then_catches_up_without_changing_writer_or_input_sequence(exited):
    store = TaskStore()
    card = store.create({"title": "Paused presentation", "tool": "codex"}, "paused-route")
    writes, snapshots = [], []

    class Terminal:
        id, status, seq, version, writer = "paused-terminal", "running", 0, 0, None
        changed = asyncio.Event()
        data = []

        def info(self):
            return {}

        def claim(self, client_id):
            self.writer = client_id

        def detach(self, client_id):
            if self.writer == client_id:
                self.writer = None

        def snapshot(self, after, client_id):
            snapshots.append(after)
            return {"type": "output", "id": self.id, "seq": self.seq, "data": "".join(self.data[after:]), "writer": self.writer == client_id}

        async def write(self, client_id, data):
            assert self.writer == client_id
            writes.append(data)

        async def produce(self):
            for n in range(1000):
                self.data.append(f"ROW_{n}\n")
                self.seq += 1
                self.version += 1
                self.changed.set()

    terminal = Terminal()
    manager = SimpleNamespace(supported=True, get=lambda key, tid: terminal)
    app = FastAPI()
    install_terminal_routes(app, manager, {"project": {"editable": True, "workspace": "/synthetic"}}, store, "synthetic-token")
    url = f"/api/local-sessions/tasks/{card['id']}/terminals/{terminal.id}/stream?targetId=project"
    with TestClient(app) as client, client.websocket_connect(url, headers={"Origin": "http://testserver"}) as socket:
        socket.send_json({"token": "synthetic-token"})
        first = socket.receive_json()
        assert first.get("displayPause") is True and first.get("displayId") == 0
        owner = terminal.writer
        socket.send_json({"type": "input", "seq": 1, "data": "before"})
        assert socket.receive_json() == {"type": "inputAck", "seq": 1}
        socket.send_json({"type": "display", "active": False, "id": 1})
        socket.send_json({"type": "ping", "id": 1})
        assert socket.receive_json() == {"type": "pong", "id": 1}
        client.portal.call(terminal.produce)
        socket.send_json({"type": "ping", "id": 2})
        assert socket.receive_json() == {"type": "pong", "id": 2}
        assert len(snapshots) == 1 and terminal.writer == owner and writes == ["before"]
        if exited:
            terminal.status = "exited"
        socket.send_json({"type": "display", "active": True, "id": 2, "after": 0})
        restored = socket.receive_json()
        assert restored["displayId"] == 2 and restored["seq"] == 1000
        assert restored["data"] == "".join(terminal.data) and restored["writer"] is True
        socket.send_json({"type": "outputAck", "seq": 1000})
        if not exited:
            socket.send_json({"type": "input", "seq": 2, "data": "after"})
            assert socket.receive_json() == {"type": "inputAck", "seq": 2}
            assert writes == ["before", "after"] and terminal.writer == owner
    store.close()


def test_independent_terminal_route_keeps_text_and_raw_bytes_in_one_sequence():
    store = TaskStore()
    card = store.create({"title": "Raw presentation", "tool": "codex"}, "raw-route")
    writes = []

    class Terminal:
        id, status, seq, version, writer = "raw-terminal", "running", 0, 0, None
        changed = asyncio.Event()

        def info(self):
            return {"binaryInput": True}

        def claim(self, client_id):
            self.writer = client_id
            self.version += 1
            self.changed.set()

        def detach(self, client_id):
            if self.writer == client_id:
                self.writer = None

        def snapshot(self, _after, client_id):
            return {"type": "output", "id": self.id, "seq": 0, "data": "", "writer": self.writer == client_id, **self.info()}

        async def write(self, client_id, data, **options):
            assert client_id == self.writer
            writes.append((data, options))

    terminal = Terminal()
    manager = SimpleNamespace(supported=True, get=lambda key, tid: terminal)
    app = FastAPI()
    install_terminal_routes(app, manager, {"project": {"editable": True, "workspace": "/synthetic"}}, store, "synthetic-token")
    url = f"/api/local-sessions/tasks/{card['id']}/terminals/{terminal.id}/stream?targetId=project"
    with TestClient(app) as client, client.websocket_connect(url, headers={"Origin": "http://testserver"}) as socket:
        socket.send_json({"token": "synthetic-token"})
        assert socket.receive_json().get("binaryInput") is True
        owner, version = terminal.writer, terminal.version
        socket.send_json({"type": "ping", "id": 7})
        assert socket.receive_json() == {"type": "pong", "id": 7}
        assert writes == [] and terminal.writer == owner and terminal.version == version
        mouse = {"type": "input", "seq": 1, "data": "\x1b[M \x80\xff", "encoding": "latin1"}
        socket.send_json(mouse)
        assert socket.receive_json() == {"type": "inputAck", "seq": 1}
        socket.send_json({"type": "ping", "id": 8})
        assert socket.receive_json() == {"type": "pong", "id": 8}
        socket.send_json(mouse)
        assert socket.receive_json() == {"type": "inputAck", "seq": 1}
        socket.send_json({"type": "input", "seq": 2, "data": "中文"})
        assert socket.receive_json() == {"type": "inputAck", "seq": 2}
        assert writes == [(mouse["data"], {"binary": True}), ("中文", {})]
        socket.send_json({**mouse, "seq": 2, "data": "中文"})
        assert socket.receive_json()["type"] == "error"
        assert len(writes) == 2
    assert terminal.writer is None
    store.close()
