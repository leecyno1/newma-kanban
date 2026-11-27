from fastapi.testclient import TestClient

from test_board_runs import fixture, TARGETS
from newma_workflow.workflow_runtime.local_sessions.server import create_app


def test_child_history_cursor_stays_on_the_authenticated_card_route(tmp_path):
    store, task, request, gateway, _ = fixture(tmp_path / "board.sqlite")
    request["adapter"] = "codex-native"
    run, _ = store.reserve_run(task["id"], request)
    store.update_run(run["id"], status="completed", gatewayTaskId="gateway-owned-123", nativeThreadId="parent")
    calls = []

    async def read(*args, cursor=None, message_id=None, text_cursor=None):
        calls.append((args, cursor, message_id, text_cursor))
        if message_id:
            return {"messageId": message_id, "role": "assistant", "text": "正文", "end": 2, "totalCharacters": 2, "nextCursor": None}
        return {"messages": [], "hasMore": False}
    gateway.read_codex_child = read

    class Catalog:
        def refresh(self): return {"sessions": [], "providers": [], "processError": False}
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=gateway, run_targets=TARGETS,
                     run_adapters=[{"id": "codex-native"}])
    url = f"/api/local-sessions/tasks/{task['id']}/runs/{run['id']}/children/child"
    cursor = '{"page":"opaque","before":null}'
    try:
        with TestClient(app) as client:
            assert client.get(url, params={"itemId": "collab", "cursor": cursor}).status_code == 401
            client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
            response = client.get(url, params={"itemId": "collab", "cursor": cursor})
            assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
            assert calls == [(("gateway-owned-123", task["id"], "board-task-sample", "parent", "collab", "child"), cursor, None, None)]
            body = client.get(url, params={"itemId": "collab", "messageId": "message", "textCursor": "text-ref"})
            assert body.status_code == 200 and body.json()["text"] == "正文"
            assert calls[-1][1:] == (None, "message", "text-ref")
            assert client.get(url, params={"itemId": "collab", "messageId": "message"}).status_code == 422
            assert client.get(url, params={"itemId": "collab", "messageId": "message", "textCursor": "text-ref", "cursor": cursor}).status_code == 422
            assert client.get(url, params={"itemId": "collab", "cursor": "x" * 4097}).status_code == 422
            assert client.get(url.replace(task["id"], "foreign-card"), params={"itemId": "collab", "cursor": cursor}).status_code == 404
            assert len(calls) == 2 and not gateway.created
    finally:
        store.close()
