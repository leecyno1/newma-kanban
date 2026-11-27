"""Use native session names; otherwise extract a short, local-only task heading."""
import re


def request_text(prompt):
    text = prompt if isinstance(prompt, str) else ''
    text = re.sub(r'<(in-app-browser-context|external_browser_tabs|environment_context)\b[^>]*>.*?</\1>',
                  '', text, flags=re.S | re.I)
    if '## My request:' in text:
        text = text.rsplit('## My request:', 1)[1]
    text = re.sub(r'^\s*codex://threads/[\w-]+[，,。\s]*', '', text)
    return text.strip()


def task_preview(prompt):
    return re.sub(r'\s+', ' ', request_text(prompt))[:400]


def display_title(prompt, *, native=None, fallback='未命名任务'):
    if isinstance(native, str) and native.strip():
        return re.sub(r'\s+', ' ', native).strip()[:180]
    text = request_text(prompt)
    if '你是 Newma-Desk 为当前 Mod 选择的本机 Agent' in text:
        mod = re.search(r'当前 Mod[：:]\s*([^\s]+)', text)
        if mod:
            return mod[1][:40] + ' · 页面任务'
    lines = [re.sub(r'^\s*(?:#{1,6}\s*|[-*]\s+)', '', line).strip() for line in text.splitlines()]
    text = next((line for line in lines if line and not re.fullmatch(r'<[^>]+>', line)), '')
    text = re.sub(r'^(?:任务标题|任务|标题|目标)[：:]\s*', '', text)
    role = re.match(r'你是[「“]([^」”]+)[」”](.*?)(?:的)?[「“]([^」”]+)[」”]Agent', text)
    if role:
        text = f'{role[1]} · {role[2].rstrip("的")} · {role[3]}'
    else:
        text = re.sub(r'^你是(.+?)\s*Agent[。.]?.*', r'\1', text)
    text = re.sub(r'^(?:(?:请你|帮我|麻烦你)[，,\s]*|[嗯呃][，,\s]+)+', '', text)
    text = re.split(r'[。！？!?]', text, maxsplit=1)[0].strip(' ：:，,；;')
    if not text or re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', text, re.I):
        return fallback
    return text if len(text) <= 48 else text[:48].rstrip() + '…'
