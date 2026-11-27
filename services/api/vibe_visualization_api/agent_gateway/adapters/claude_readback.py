"""Read visible text from one owned Claude prompt; never resume or change its outcome."""
import json


def read_prompt_reply(path, session_id, prompt_id):
    chain, answers = set(), {}
    found = False
    with path.open("rb") as stream:
        for line in stream:
            try:
                row = json.loads(line)
            except (ValueError, UnicodeError):
                continue  # A writer may still be appending the last line.
            if not isinstance(row, dict) or row.get("sessionId") != session_id or row.get("isSidechain"):
                continue
            identity, parent = row.get("uuid"), row.get("parentUuid")
            kind, message = row.get("type"), row.get("message")
            if identity == prompt_id:
                if found or kind != "user":
                    return None
                found = True
                chain.add(identity)
                continue
            if not found:
                continue
            if kind not in {"user", "assistant"}:
                # Claude persists attachment/system nodes between visible messages.
                # Follow their identity edges without exposing injected context.
                if isinstance(identity, str) and identity and parent in chain:
                    chain.add(identity)
                continue
            if not isinstance(message, dict) or not isinstance(identity, str) or not identity:
                return None
            content = message.get("content")
            # Another human prompt or a different branch is not this run's answer.
            # Tool-result user records remain part of the same native prompt.
            if kind == "user" and (not isinstance(content, list) or not content
                    or any(not isinstance(block, dict) or block.get("type") != "tool_result" for block in content)):
                return None
            if parent not in chain:
                return None
            chain.add(identity)
            if kind == "assistant" and isinstance(content, list):
                text = "\n".join(block["text"] for block in content if isinstance(block, dict)
                    and block.get("type") == "text" and isinstance(block.get("text"), str))
                if text:
                    answers[identity] = text
    return "\n\n".join(answers.values())[:20000] or None
