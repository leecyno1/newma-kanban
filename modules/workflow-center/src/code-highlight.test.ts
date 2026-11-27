import { expect, it } from "vitest";
import { codeHighlighter } from "./code-highlight";

it("emits only tokens with a Desk colour, leaving unstyled syntax in the plain text gaps", async () => {
  const text = 'export const row = { id: 1, label: "中文", enabled: true };';
  const highlight = await codeHighlighter("typescript");
  const tokens = highlight!(text);
  expect(tokens.map(token => [text.slice(token.from, token.to), token.classes])).toEqual([
    ["export", "tok-keyword"], ["const", "tok-keyword"], ["1", "tok-number"],
    ['"中文"', "tok-string"], ["true", "tok-bool"],
  ]);
});

it("keeps every visible colour in a long block without creating punctuation or variable nodes", async () => {
  const text = Array.from({ length: 400 }, (_, i) => `export const row${i} = { id: ${i}, label: "中文", enabled: true };`).join("\n");
  const highlight = await codeHighlighter("ts");
  const tokens = highlight!(text);
  expect(tokens).toHaveLength(2000);
  expect(tokens.filter(token => token.classes === "tok-string")).toHaveLength(400);
  expect(tokens.filter(token => token.classes === "tok-bool")).toHaveLength(400);
  expect(tokens.every((token, i) => token.from >= (tokens[i - 1]?.to ?? 0) && token.to > token.from)).toBe(true);
});
