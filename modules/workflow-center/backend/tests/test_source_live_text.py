from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def test_explicit_text_read_is_scoped_authenticated_and_rechecked(tmp_path):
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    card = catalog.card("opencode", "ses_original", "original", str(tmp_path), 0)
    snapshot = {"sessions": [card], "processError": False, "providers": []}
    catalog.refresh = lambda: snapshot
    store = TaskStore(":memory:")
    store.sync([card])
    task = store.list()[0]
    calls = []
    class Live:
        async def message_text(self, session, workspace, message_id, text_cursor):
            calls.append((session, str(workspace), message_id, text_cursor))
            if text_cursor == "change":
                snapshot["sessions"] = []
            return {"messageId": message_id, "role": "user", "text": "合成正文", "end": 4, "totalCharacters": 4, "nextCursor": None}
    client = TestClient(create_app(catalog=catalog, task_store=store, source_live=Live(),
                                   run_targets={"project": {"workspace": str(tmp_path)}}))
    url = f"/api/local-sessions/tasks/{task['id']}/source-live/message-text"
    assert client.get(url, params={"messageId": "msg_long"}).status_code == 401
    connection = client.get("/api/local-session-connection").json()
    client.headers["X-Local-Session-Token"] = connection["token"]
    result = client.get(url, params={"messageId": "msg_long"})
    assert result.status_code == 200 and result.json()["text"] == "合成正文"
    assert result.headers["cache-control"] == "no-store"
    assert calls == [("ses_original", str(tmp_path), "msg_long", None)]
    result = client.get(url, params={"messageId": "msg_long", "cursor": "change"})
    assert result.status_code == 409 and "合成正文" not in result.text
    store.close()
