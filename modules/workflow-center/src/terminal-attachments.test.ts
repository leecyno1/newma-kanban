import { expect, it } from "vitest";
import { terminalAttachmentInput } from "./TerminalAttachments";
import type { TerminalAttachment } from "./local-session-client";

it("formats explicit native references as one line, with control characters quoted", () => {
  const item = { name: 'a\n"b"\r.txt', path: "/tmp/space 文/a\u2028b\u0085/content" } as TerminalAttachment;
  const text = terminalAttachmentInput([item]);
  expect(text).toContain('a\\n\\"b\\"\\r.txt');
  expect(text).toContain("space 文");
  expect(text).not.toMatch(/[\r\n\u0085\u2028\u2029]/);
});
