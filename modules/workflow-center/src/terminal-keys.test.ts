import { describe, expect, it } from "vitest";
import { TERMINAL_KEYS, TERMINAL_KEY_GROUPS, terminalKeySequence, terminalNavigationKey, terminalNewlineKey } from "./terminal-keys";

describe("terminal quick keys", () => {
  it("uses verified native newline keys and does not guess shell or unverified CLI behavior", () => {
    for (const tool of ["codex", "claude", "hermes", "opencode"]) expect(terminalKeySequence(terminalNewlineKey(tool)!)).toBe("\n");
    for (const tool of [undefined, "qoder", "shell", "toString"]) expect(terminalNewlineKey(tool)).toBeUndefined();
  });
  it("shares explicit native navigation without reserving Ctrl or ordinary terminal keys", () => {
    const key = { key: "m", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true };
    for (const letter of ["k", "m", "p"]) expect(terminalNavigationKey({ ...key, key: letter })).toBe(true);
    expect(terminalNavigationKey({ ...key, key: "Enter" })).toBe(true);
    expect(terminalNavigationKey({ ...key, key: "Enter", shiftKey: false })).toBe(false);
    expect(terminalNavigationKey({ ...key, key: "Enter", metaKey: false, ctrlKey: true })).toBe(false);
    expect(terminalNavigationKey({ ...key, key: "j", shiftKey: false })).toBe(true);
    expect(terminalNavigationKey({ ...key, key: "p", shiftKey: false })).toBe(false);
    expect(terminalNavigationKey({ ...key, key: "p", shiftKey: false }, true)).toBe(true);
    expect(terminalNavigationKey({ ...key, key: "p", shiftKey: false, ctrlKey: true, metaKey: false }, true)).toBe(false);
    expect(terminalNavigationKey({ ...key, key: "F" }, true)).toBe(false);
    expect(terminalNavigationKey({ ...key, key: "F" }, true, true)).toBe(true);
    expect(terminalNavigationKey({ ...key, key: "F", metaKey: false, ctrlKey: true }, true, true)).toBe(false);
    expect(terminalNavigationKey({ ...key, key: "D" }, true, true)).toBe(false);
    expect(terminalNavigationKey({ ...key, key: "D" }, true, true, true)).toBe(true);
    expect(terminalNavigationKey({ ...key, key: "D", metaKey: false, ctrlKey: true }, true, true, true)).toBe(false);
    expect(terminalNavigationKey({ ...key, key: "D", shiftKey: false }, true, true, true)).toBe(false);
    expect(terminalNavigationKey({ ...key, ctrlKey: true, metaKey: false })).toBe(false);
    expect(terminalNavigationKey({ ...key, altKey: true })).toBe(false);
  });
  it("sends native control sequences without paste wrappers or extra Enter", () => {
    expect(TERMINAL_KEYS.map(key => terminalKeySequence(key.id))).toEqual([
      "\x1b", "\t", "\x1b[Z", "\x1b[D", "\x1b[B", "\x1b[A", "\x1b[C", "\x7f", "\r", "\x03",
    ]);
    expect(new Set(TERMINAL_KEYS.map(key => key.id)).size).toBe(TERMINAL_KEYS.length);
  });
  it("follows application cursor mode only for direction keys", () => {
    for (const key of TERMINAL_KEYS) {
      const normal = terminalKeySequence(key.id);
      expect(terminalKeySequence(key.id, true)).toBe(["left", "down", "up", "right"].includes(key.id)
        ? normal.replace("[", "O") : normal);
    }
  });
  it("provides traditional Ctrl and Alt keys without a paste wrapper or extra Enter", () => {
    const controls = TERMINAL_KEY_GROUPS.find(group => group.label === "Ctrl 组合键")!.keys;
    const alts = TERMINAL_KEY_GROUPS.find(group => group.label === "Alt 组合键")!.keys;
    for (let index = 0; index < 26; index++) {
      expect(terminalKeySequence(controls[index]!.id)).toBe(String.fromCharCode(index + 1));
      expect(terminalKeySequence(alts[index]!.id)).toBe("\x1b" + String.fromCharCode(97 + index));
    }
    expect(terminalKeySequence("ctrl-space")).toBe("\0");
    expect(terminalKeySequence("ctrl-backslash")).toBe("\x1c");
    expect(terminalKeySequence("alt-enter")).toBe("\x1b\r");
    const ids = TERMINAL_KEY_GROUPS.flatMap(group => group.keys.map(key => key.id));
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("encodes navigation and function keys using the current cursor mode only where needed", () => {
    expect(terminalKeySequence("home")).toBe("\x1b[H");
    expect(terminalKeySequence("home", true)).toBe("\x1bOH");
    expect(terminalKeySequence("end", true)).toBe("\x1bOF");
    expect(terminalKeySequence("delete")).toBe("\x1b[3~");
    expect(terminalKeySequence("pageup")).toBe("\x1b[5~");
    expect(terminalKeySequence("pagedown")).toBe("\x1b[6~");
    expect((["f1", "f4", "f5", "f12"] as const).map(key => terminalKeySequence(key))).toEqual(["\x1bOP", "\x1bOS", "\x1b[15~", "\x1b[24~"]);
  });
});
