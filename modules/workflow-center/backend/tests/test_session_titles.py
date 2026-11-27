import json
import sqlite3

from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.session_titles import display_title
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def test_native_title_wins_without_summarizing_user_name():
    assert display_title('这是一整段任务正文。还有很多要求。', native='  基金投决 · 风险复核  ') == '基金投决 · 风险复核'


def test_fallback_extracts_request_not_browser_context_or_thread_url():
    prompt = '<in-app-browser-context>不要把浏览器说明当标题</in-app-browser-context>\n## My request:\ncodex://threads/019f7a9c-6bc0-7a63-a22a-f8950da80eef\n请你优化资金监控看板。下面是具体需求……'
    assert display_title(prompt) == '优化资金监控看板'
    assert len(display_title('改进基金组合的风险评估和交易决策' * 10)) <= 49


def test_fallback_uses_explicit_heading_and_identifies_gateway_task():
    assert display_title('## 任务：闲鱼显卡比价\n每天抓取报价') == '闲鱼显卡比价'
    assert display_title('你是 Newma-Desk 为当前 Mod 选择的本机 Agent。\n当前 Mod：capital-overview\n工作目录：/tmp/demo') == 'capital-overview · 页面任务'
    assert display_title('', fallback='研究项目 · 未命名任务') == '研究项目 · 未命名任务'
    assert display_title('你是「默丘利Lab」日更市场点评的「发布」Agent。每天执行发布。') == '默丘利Lab · 日更市场点评 · 发布'


def test_codex_reads_name_then_native_index_and_refreshes_renames(tmp_path):
    root = tmp_path / '.codex'
    root.mkdir()
    with sqlite3.connect(root / 'state_5.sqlite') as db:
        db.execute('CREATE TABLE threads(id,title,name,cwd,updated_at,source,model,rollout_path,archived)')
        db.executemany("INSERT INTO threads VALUES (?,?,?, ?,0,'cli',NULL,'',0)", [
            ('named', '原始需求正文。很多细节', '原生标题', str(tmp_path)),
            ('indexed', '原始需求正文。很多细节', None, str(tmp_path)),
        ])
    index = root / 'session_index.jsonl'
    index.write_text('\n'.join(json.dumps(row) for row in [
        {'id': 'named', 'thread_name': '过期索引名称'},
        {'id': 'indexed', 'thread_name': '索引旧名称'},
        {'id': 'indexed', 'thread_name': '索引新名称'},
    ]))
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog._codex()
    assert catalog.records['codex:named']['card']['title'] == '原生标题'
    assert catalog.records['codex:indexed']['card']['title'] == '索引新名称'
    with index.open('a') as stream:
        stream.write('\n' + json.dumps({'id': 'indexed', 'thread_name': '再次改名'}))
    catalog._codex('indexed')
    assert catalog.records['codex:indexed']['card']['title'] == '再次改名'


def test_qoder_reads_ai_title_and_preserves_explicit_custom_title(tmp_path):
    root = tmp_path / '.qoder/projects/demo'
    root.mkdir(parents=True)
    path = root / 'selected.jsonl'
    rows = [
        {'type': 'user', 'sessionId': 'selected', 'cwd': str(tmp_path), 'message': {'content': '正文内容。并不是标题'}},
        {'type': 'ai-title', 'sessionId': 'selected', 'aiTitle': '显卡比价工具'},
        {'type': 'ai-title', 'sessionId': 'unrelated', 'aiTitle': '其他会话不能串入'},
    ]
    path.write_text('\n'.join(json.dumps(row) for row in rows))
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog._jsonl('qoder')
    assert catalog.records['qoder:selected']['card']['title'] == '显卡比价工具'
    with path.open('a') as stream:
        stream.write('\n' + json.dumps({'customTitle': '用户手动命名'}))
    catalog._jsonl('qoder')
    assert catalog.records['qoder:selected']['card']['title'] == '用户手动命名'


def test_unavailable_old_session_has_heading_without_rewriting_task_record():
    store = TaskStore()
    try:
        store.sync([{'id': 'qoder:old', 'title': '检查基金的风险。下面是一大段正文', 'tool': 'qoder', 'projectName': '基金研究'}])
        saved = store._all()[0]
        assert store.list()[0]['title'] == '检查基金的风险'
        assert store.get(saved['id'])['title'] == '检查基金的风险'
        assert store._all()[0] == saved
    finally:
        store.close()
