import pytest
from fastapi.testclient import TestClient
from newma_workflow.workflow_runtime.external import Settings
from newma_workflow.workflow_runtime.standalone import create_app

@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(Settings(database_path=tmp_path / "workflow.db", enable_worker=False))) as value:
        yield value
