import { expect, it } from "vitest";
import { terminalDraftCommands, terminalNativeCommands } from "./terminal-native-commands";

it("keeps native command spellings specific to each CLI", () => {
  expect(terminalNativeCommands("codex").find(item => item.label === "模型与推理")?.text).toBe("/model");
  expect(terminalNativeCommands("opencode").find(item => item.label === "模型与推理")?.text).toBe("/models");
  expect(terminalNativeCommands("hermes").find(item => item.label === "整理上下文")?.text).toBe("/compress");
  for (const tool of ["codex", "claude", "qoder", "hermes", "opencode"]) {
    const items = terminalNativeCommands(tool);
    expect(items.length).toBeGreaterThan(0);
    expect(new Set(items.map(item => item.text)).size).toBe(items.length);
    for (const item of items) { expect(item.text).toMatch(/^\/(?:[a-z]+)?$/); expect(item.note).toBeTruthy(); }
  }
});

it("offers the CLI-owned command menu only for verified slash-menu integrations", () => {
  for (const tool of ["codex", "claude", "hermes", "opencode"]) {
    const command = terminalNativeCommands(tool).find(item => item.text === "/");
    expect(command?.label).toBe("全部命令与技能"); expect(command?.note).toContain("空白输入框");
  }
  expect(terminalNativeCommands("qoder").some(item => item.text === "/")).toBe(false);
});

it("does not advertise commands for shell or unknown agent identities", () => {
  for (const tool of [undefined, "", "shell", "openclaw", "toString", "__proto__"]) expect(terminalNativeCommands(tool)).toEqual([]);
});

it.each([
  ["codex", ["/skills", "/plan", "/review", "/diff", "/ps", "/init", "/config"]],
  ["claude", ["/agents", "/effort", "/plan", "/review", "/rewind", "/tasks", "/usage", "/memory", "/config", "/diff", "/copy"]],
  ["opencode", ["/details", "/undo", "/redo", "/init", "/themes", "/editor", "/export"]],
] as const)("indexes %s's native workflow controls without confusing them with a draft operation", (tool, expected) => {
  const commands = terminalNativeCommands(tool);
  expect(commands.map(item => item.text)).toEqual(expect.arrayContaining([...expected]));
  for (const text of expected) expect(commands.find(item => item.text === text)?.note).toBeTruthy();
  for (const text of ["/undo", "/redo", "/rewind"]) {
    const command = commands.find(item => item.text === text);
    if (command) expect(command.note).toMatch(/文件|工程/);
  }
  // Switching the native session needs a separate board identity/rebinding flow.
  expect(commands.some(item => ["/new", "/resume", "/fork"].includes(item.text))).toBe(false);
});

it("offers each provider's own review and revert spelling in draft completion", () => {
  expect(terminalDraftCommands("/rev", 4, 4, "codex")?.commands.map(item => item.text)).toEqual(["/review"]);
  expect(terminalDraftCommands("/rew", 4, 4, "claude")?.commands.map(item => item.text)).toEqual(["/rewind"]);
  expect(terminalDraftCommands("/und", 4, 4, "opencode")?.commands.map(item => item.text)).toEqual(["/undo"]);
  expect(terminalDraftCommands("/und", 4, 4, "codex")).toBeUndefined();
});

it("completes only the leading command token with the current CLI vocabulary", () => {
  expect(terminalDraftCommands("/mo", 3, 3, "codex")?.commands.map(item => item.text)).toEqual(["/model"]);
  expect(terminalDraftCommands("/MO", 3, 3, "opencode")?.commands.map(item => item.text)).toEqual(["/models"]);
  expect(terminalDraftCommands("/模型", 3, 3, "hermes")?.commands.map(item => item.text)).toEqual(["/model"]);
  expect(terminalDraftCommands("/co", 3, 3, "hermes")?.commands.map(item => item.text)).toEqual(["/context", "/compress"]);
  expect(terminalDraftCommands("/", 1, 1, "codex")?.commands).toEqual(terminalNativeCommands("codex"));
});

it("finds the complete token boundary without consuming arguments or following lines", () => {
  const value = "/model keep-arguments\nnext-line";
  expect(terminalDraftCommands(value, 3, 3, "codex")?.end).toBe(6);
  expect(terminalDraftCommands("/co\nnext-line", 3, 3, "hermes")?.end).toBe(3);
  for (const [text, start, end] of [[value, 2, 4], [value, 7, 7], ["Explain /mo", 11, 11], ["line\n/mo", 8, 8], ["", 0, 0], ["/mo", -1, -1], ["/mo", 4, 4]] as const) {
    expect(terminalDraftCommands(text, start, end, "codex")).toBeUndefined();
  }
  for (const tool of ["shell", "openclaw", "__proto__"]) expect(terminalDraftCommands("/", 1, 1, tool)).toBeUndefined();
  expect(terminalDraftCommands("/unknown", 8, 8, "codex")).toBeUndefined();
});
