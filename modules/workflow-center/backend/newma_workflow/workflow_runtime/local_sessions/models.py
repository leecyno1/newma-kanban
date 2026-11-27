"""Model choices for native CLI resume; never change an in-flight generation."""
from __future__ import annotations

import re
import subprocess
import threading
import time
from pathlib import Path

from .catalog import executable, read_json

MODEL_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/+\[\]-]{0,159}$")
RESUME_TOOLS = {"codex", "claude", "qoder"}


def valid_model(value):
    return isinstance(value, str) and bool(MODEL_ID.fullmatch(value))


class ModelChoices:
    def __init__(self, codex_root=None, codex_live=None):
        self.cache = {}
        # Coalesce each CLI's directory reads without making other agents wait
        # for a slow account/model-list command.
        self.locks = {tool: threading.Lock() for tool in RESUME_TOOLS}
        self.codex_root = Path(codex_root) if codex_root is not None else None
        self.codex_live = codex_live

    def read(self, card, home):
        tool = card["tool"]
        if card.get("replyMode") == "steer":
            return {"supported": False, "models": [], "note": "正在补充原轮次，模型由原工具保持；请等本轮结束后再选模型。"}
        if tool not in RESUME_TOOLS:
            return {"supported": False, "models": [], "note": "该工具尚未接通模型选择，请在原工具中调整。"}
        if card.get("replyMode") == "live-start" and self.codex_live:
            try:
                models = self.codex_live.model_options(card.get("nativeId"))
                return {"supported": True, "models": models, "note": "来自已连接的 Codex 原端目录；账户可用性以原端为准，选择会影响原线程本轮及后续轮次。"}
            except Exception:
                pass  # Do not expose upstream errors or mistake stale cache for native evidence.
        with self.locks[tool]:
            cached = self.cache.get(tool)
            if cached and time.monotonic() - cached[0] < 300:
                result = cached[1]
            else:
                result = self._load(tool, home)
                self.cache[tool] = (time.monotonic(), result)
        # Transcript model codes are not necessarily accepted CLI model identifiers.
        if card.get("replyMode") == "live-start":
            return {"supported": True, **result, "note": "原端模型目录暂不可读；显示本机缓存或手动输入，实际可用性由原端确认，选择会影响原线程本轮及后续轮次。"}
        return {"supported": True, **result}

    def _load(self, tool, home):
        names = []
        note = "发送时通过原CLI指定模型，不修改正在生成的一轮；实际可用性由原CLI核验。"
        try:
            if tool == "qoder":
                binary = executable(tool, home)
                if not binary:
                    raise ValueError("CLI unavailable")
                response = subprocess.run([binary, "--list-models"], cwd=home, capture_output=True,
                                          text=True, timeout=8, check=True)
                # Current Qoder lists a single MODEL column (also with output-format=json).
                names = [line.strip() for line in response.stdout.splitlines()
                         if line.strip().upper() != "MODEL" and valid_model(line.strip())]
                if not names:
                    raise ValueError("model list unavailable")
                note = "来自 Qoder 当前账户的模型列表；选择后随下一条消息发送，不打断正在生成的回复。"
            elif tool == "codex":
                cache = read_json((self.codex_root or home / ".codex") / "models_cache.json")
                names = [item.get("slug") for item in cache.get("models", [])
                         if isinstance(item, dict) and item.get("visibility") != "hide"]
                note = "来自 Codex 本机模型缓存；也可填写原CLI支持的模型ID，账户可用性由CLI核验。"
            elif tool == "claude":
                # Official aliases advertised by the installed CLI; not an account quota check.
                names = ["sonnet", "opus", "fable"]
                note = "Claude 原生模型别名；也可填写完整模型ID，账户可用性由CLI核验。"
        except (OSError, ValueError, subprocess.SubprocessError):
            note = "模型列表暂不可读；可沿用默认，或填写原CLI已配置的模型ID。不会自动换成其他模型。"
        names = list(dict.fromkeys(name for name in names if valid_model(name)))
        return {"models": [{"id": name, "label": name} for name in names[:100]], "note": note}
