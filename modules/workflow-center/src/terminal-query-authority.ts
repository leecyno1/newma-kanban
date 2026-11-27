import type { Terminal } from "@xterm/xterm";

// A server-owned emulator answers terminal queries even when no view is open.
// Suppress only these output-parser replies, never keyboard/mouse/paste input.
export function registerServerTerminalQueries(terminal: Terminal, serverOwned: () => boolean) {
  const handlers = [
    ...[{ final: "n" }, { prefix: "?", final: "n" }, { final: "c" }, { prefix: ">", final: "c" },
      { intermediates: "$", final: "p" }, { prefix: "?", intermediates: "$", final: "p" }]
      .map(identifier => terminal.parser.registerCsiHandler(identifier, () => serverOwned())),
    terminal.parser.registerCsiHandler({ final: "t" }, params => serverOwned() && params[0] === 18),
    terminal.parser.registerDcsHandler({ intermediates: "$", final: "q" }, () => serverOwned()),
    ...[10, 11, 12].map(code => terminal.parser.registerOscHandler(code, data => serverOwned() && data === "?")),
  ];
  return () => handlers.forEach(handler => handler.dispose());
}

export function terminalThemeColor(value: string) {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value;
  if (/^#[0-9a-f]{3}$/i.test(value)) return "#" + value.slice(1).split("").map(part => part + part).join("");
  const components = value.match(/^rgba?\(\s*(\d+)[, ]+\s*(\d+)[, ]+\s*(\d+)/);
  return components ? "#" + components.slice(1).map(part => Math.min(255, Number(part)).toString(16).padStart(2, "0")).join("") : undefined;
}
