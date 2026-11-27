"""Opt-in loopback acceptance against an explicitly installed candidate package."""
from __future__ import annotations

import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import time

import httpx
import pytest


@pytest.mark.skipif(not os.environ.get("WORKFLOW_ACCEPTANCE_INSTALL"), reason="explicit isolated package required")
def test_independent_http_worker_continues_after_other_schedule_failure(tmp_path: Path):
    installed = Path(os.environ["WORKFLOW_ACCEPTANCE_INSTALL"]).resolve(strict=True)
    assert (installed / "newma_workflow" / "workflow_runtime" / "standalone.py").is_file()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    database = tmp_path / "workflow.sqlite3"
    process = subprocess.Popen(
        [sys.executable, "-u", "-m", "newma_workflow.workflow_runtime.standalone", "--database-path", str(database),
         "--host", "127.0.0.1", "--port", str(port)], cwd=tmp_path,
        env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LANG": "en_US.UTF-8", "PYTHONPATH": str(installed)},
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    origin = f"http://127.0.0.1:{port}"
    try:
        with httpx.Client(base_url=origin, trust_env=False, timeout=3) as client:
            deadline = time.monotonic() + 20
            while True:
                assert process.poll() is None, "isolated service exited during startup"
                try:
                    health = client.get("/api/health")
                    if health.status_code == 200:
                        break
                except httpx.TransportError:
                    pass
                assert time.monotonic() < deadline, "isolated service startup timed out"
                time.sleep(0.05)
            assert health.json()["workerEnabled"] is True

            def create_schedule(workspace: str):
                headers = {"X-User-Id": "test-owner", "X-Workspace-Id": workspace}
                template = client.post("/api/workflows/templates", headers=headers, json={"name": "sample", "nodes": [
                    {"id": "node", "name": "sample", "roleKey": "owner", "executorId": "noop"},
                ]})
                assert template.status_code == 201
                run = client.post("/api/workflows/runs", headers=headers, json={"templateId": template.json()["id"], "title": "sample"})
                assert run.status_code == 201
                trigger = client.post(f"/api/workflows/runtime/runs/{run.json()['id']}/triggers", headers=headers,
                    json={"triggerType": "schedule", "intervalSeconds": 3600})
                assert trigger.status_code == 201
                return headers, trigger.json()["id"]

            bad_headers, bad_id = create_schedule("synthetic-bad")
            good_headers, good_id = create_schedule("synthetic-good")
            # Only this test's temporary database is modified: an invalid run
            # represents a permanently failing due schedule without external I/O.
            with sqlite3.connect(database) as db:
                db.execute("UPDATE workflow_runtime_triggers SET run_id = ?, next_fire_at = ? WHERE organization_id = ? AND id = ?",
                           ("missing-run", "2000-01-01T00:00:00+00:00", "synthetic-bad", bad_id))
                # Default batch size is 100: one full batch must fail before
                # the next organization's schedule becomes eligible.
                for index in range(99):
                    db.execute("""INSERT INTO workflow_runtime_triggers
                        (organization_id, id, run_id, trigger_type, event_type, interval_seconds, cron_expression, timezone,
                         next_fire_at, enabled, requested_by, user_id, input_json, created_at, updated_at)
                        SELECT organization_id, ?, run_id, trigger_type, event_type, interval_seconds, cron_expression, timezone,
                         next_fire_at, enabled, requested_by, user_id, input_json, created_at, updated_at
                        FROM workflow_runtime_triggers WHERE organization_id = ? AND id = ?""",
                        (f"synthetic-trigger-{index:03d}", "synthetic-bad", bad_id))
                db.execute("UPDATE workflow_runtime_triggers SET next_fire_at = ? WHERE organization_id = ? AND id = ?",
                           ("2001-01-01T00:00:00+00:00", "synthetic-good", good_id))
            deadline = time.monotonic() + 25
            while True:
                assert process.poll() is None, "isolated service exited during dispatch"
                response = client.get("/api/workflows/runtime/executions", headers=good_headers)
                assert response.status_code == 200
                executions = response.json()["executions"]
                if executions and executions[0]["status"] == "completed":
                    break
                assert time.monotonic() < deadline, "healthy schedule did not complete"
                time.sleep(0.1)
            assert len(executions) == 1
            assert executions[0]["input"]["triggerId"] == good_id
            bad_executions = client.get("/api/workflows/runtime/executions", headers=bad_headers)
            assert bad_executions.status_code == 200 and bad_executions.json()["executions"] == []
            assert client.get(f"/api/workflows/runtime/executions/{executions[0]['id']}", headers=bad_headers).status_code == 404
            bad_triggers = client.get("/api/workflows/runtime/triggers", headers=bad_headers).json()["triggers"]
            assert len(bad_triggers) == 100
            assert any(row["id"] == bad_id and row["nextFireAt"].startswith("2000-") for row in bad_triggers)
    finally:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
