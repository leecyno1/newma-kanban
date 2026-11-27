"""Latest public child reply, isolated from the main conversation's text IDs."""
from __future__ import annotations


class ClaudeChildOutput:
    def __init__(self):
        self.messages = {}
        self.next_ids = {}

    def discard(self, parent):
        self.messages.pop(parent, None)
        self.next_ids.pop(parent, None)

    def _new(self, parent, native_id=None):
        number = self.next_ids.get(parent, 0) + 1
        self.next_ids[parent] = number
        state = {"id": str(number), "native_id": native_id, "blocks": {}, "truncated": False}
        self.messages[parent] = state
        return state

    def observe(self, parent, message):
        kind = message.get("type")
        event = message.get("event", {})
        if kind == "stream_event" and event.get("type") == "message_start":
            native_id = event.get("message", {}).get("id")
            state = self.messages.get(parent)
            if not state or not native_id or state["native_id"] != native_id:
                self._new(parent, native_id)
            return None
        if kind == "stream_event" and event.get("type") == "content_block_delta":
            delta = event.get("delta", {})
            if delta.get("type") != "text_delta" or not isinstance(delta.get("text"), str) or not delta["text"]:
                return None
            state = self.messages.get(parent) or self._new(parent)
            index = event.get("index", 0)
            state["blocks"][index] = state["blocks"].get(index, "") + delta["text"]
        elif kind == "assistant":
            content = message.get("message", {}).get("content", [])
            if not isinstance(content, list):
                return None
            blocks = {index: block["text"] for index, block in enumerate(content)
                      if block.get("type") == "text" and isinstance(block.get("text"), str) and block["text"]}
            if not blocks:
                return None
            # Final block indexes can differ from streaming indexes when a
            # provider omits thinking. Replace, never append a duplicate reply.
            native_id = message.get("message", {}).get("id")
            state = self.messages.get(parent)
            if not state or native_id and state["native_id"] and native_id != state["native_id"]:
                state = self._new(parent, native_id)
            elif native_id and not state["native_id"]:
                state["native_id"] = native_id
            state["blocks"], state["truncated"] = blocks, False
        else:
            return None
        # Keep a bounded tail for the current child reply, not its full history.
        remaining = 16000
        for index in reversed(list(state["blocks"])):
            text = state["blocks"][index]
            if len(text) > remaining:
                state["truncated"] = True
            state["blocks"][index] = text[-remaining:] if remaining else ""
            remaining = max(0, remaining - len(text))
        output = "\n\n".join(text for text in state["blocks"].values() if text)
        return {"output": output[-16000:], "outputTruncated": state["truncated"] or len(output) > 16000, "messageId": state["id"]}
