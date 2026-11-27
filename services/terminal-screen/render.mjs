import { createInterface } from "node:readline";
import headless from "@xterm/headless";
import serialization from "@xterm/addon-serialize";
const { Terminal } = headless;
const { SerializeAddon } = serialization;

// One Gateway-owned emulator per PTY. No shell, model client, or project code.
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
let terminal, serialize;
const colors = { 10: "#ffffff", 11: "#000000", 12: "#ffffff" };
const rgb = value => "rgb:" + value.slice(1).match(/../g).map(part => part + part).join("/");
try {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const message = JSON.parse(line);
    if (message.type === "init") {
      if (terminal) throw new Error("already initialized");
      terminal = new Terminal({ cols: message.cols, rows: message.rows, scrollback: 3000,
        allowProposedApi: true, windowOptions: { getWinSizeChars: true } });
      serialize = new SerializeAddon(); terminal.loadAddon(serialize);
      terminal.onData(data => send({ type: "reply", data }));
      // Headless xterm has no renderer/theme service to answer these requests.
      for (const code of [10, 11, 12]) terminal.parser.registerOscHandler(code, data => {
        if (data === "?") send({ type: "reply", data: `\x1b]${code};${rgb(colors[code])}\x1b\\` });
        else if (/^#[0-9a-f]{6}$/i.test(data)) colors[code] = data;
        return true;
      });
      send({ type: "ready" });
    } else if (message.type === "write") {
      await new Promise(resolve => terminal.write(message.data, resolve));
    } else if (message.type === "resize") {
      terminal.resize(message.cols, message.rows);
    } else if (message.type === "theme") {
      for (const [code, name] of [[10, "foreground"], [11, "background"], [12, "cursor"]]) {
        if (/^#[0-9a-f]{6}$/i.test(message[name])) colors[code] = message[name];
      }
    } else if (message.type === "snapshot") {
      send({ type: "snapshot", id: message.id, seq: message.seq, cols: terminal.cols, rows: terminal.rows,
        data: serialize.serialize({ scrollback: 3000 }) });
    } else throw new Error("unsupported terminal operation");
  }
} catch {
  process.exitCode = 1; // Protocol errors never echo output or project contents.
} finally {
  terminal?.dispose();
}
