import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";
import headless from "@xterm/headless";
import { registerServerTerminalQueries, terminalThemeColor } from "../../modules/workflow-center/src/terminal-query-authority.ts";
const { Terminal } = headless;
const write = (term, data) => new Promise(resolve => term.write(data, resolve));

async function renderer(t) {
  const child = spawn(process.execPath, [new URL("render.mjs", import.meta.url).pathname], { stdio: ["pipe", "pipe", "inherit"] });
  const replies = [], pending = new Map();
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  createInterface({ input: child.stdout }).on("line", line => {
    const frame = JSON.parse(line);
    if (frame.type === "ready") ready();
    else if (frame.type === "reply") replies.push(frame.data);
    else if (frame.type === "snapshot") { pending.get(frame.id)?.(frame); pending.delete(frame.id); }
  });
  const send = value => child.stdin.write(JSON.stringify(value) + "\n");
  t.after(async () => { const exited = once(child, "exit"); child.stdin.end(); await exited; });
  send({ type: "init", cols: 80, rows: 24 }); await started;
  return { send, replies, snapshot: seq => new Promise(resolve => {
    pending.set(seq, resolve); send({ type: "snapshot", id: seq, seq });
  }) };
}

test("server answers split terminal queries with no browser and preserves a real alternate screen", { timeout: 6000 }, async t => {
  const peer = await renderer(t);
  peer.send({ type: "theme", foreground: "#eeeeee", background: "#123456", cursor: "#eeeeee" });
  peer.send({ type: "write", data: "NORMAL_HISTORY\r\n\x1b[?1049h\x1b[2J\x1b[3;2H\x1b[31m牛马 TUI\x1b[0m\x1b[?2004h\x1b[4;" });
  peer.send({ type: "write", data: "7H\x1b[6n\x1b[c\x1b[18t\x1b]11;?\x07" });
  const image = await peer.snapshot(2);
  assert.deepEqual(peer.replies, ["\x1b[4;7R", "\x1b[?1;2c", "\x1b[8;24;80t", "\x1b]11;rgb:1212/3434/5656\x1b\\"]);
  const restored = new Terminal({ cols: image.cols, rows: image.rows, allowProposedApi: true });
  t.after(() => restored.dispose());
  await write(restored, image.data);
  assert.equal(restored.buffer.active.type, "alternate");
  assert.equal(restored.buffer.active.getLine(2).translateToString(true).trim(), "牛马 TUI");
  assert.equal(restored.buffer.active.getLine(2).getCell(1).getFgColor(), 1);
  assert.equal(restored.buffer.active.cursorX, 6); assert.equal(restored.buffer.active.cursorY, 3);
  assert.equal(restored.modes.bracketedPasteMode, true);
  await write(restored, "\x1b[?1049l");
  assert.equal(restored.buffer.active.getLine(0).translateToString(true), "NORMAL_HISTORY");
});

test("browser parser delegates capability replies only, retaining user paste and legacy terminal behavior", async t => {
  const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true, windowOptions: { getWinSizeChars: true } });
  t.after(() => term.dispose());
  let server = true;
  const dispose = registerServerTerminalQueries(term, () => server);
  const sent = []; term.onData(data => sent.push(data));
  await write(term, "\x1b[6n\x1b[c\x1b[>c\x1b[18t\x1b[?2004$p\x1bP$qm\x1b\\");
  assert.deepEqual(sent, []);
  term.input("hello", true); assert.deepEqual(sent, ["hello"]);
  server = false; await write(term, "\x1b[6n"); assert.equal(sent.at(-1), "\x1b[1;1R");
  dispose(); server = true; await write(term, "\x1b[c"); assert.equal(sent.at(-1), "\x1b[?1;2c");
  assert.equal(terminalThemeColor("rgb(18, 52, 86)"), "#123456");
  assert.equal(terminalThemeColor("#abc"), "#aabbcc");
});
