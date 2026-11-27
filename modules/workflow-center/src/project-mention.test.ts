import { expect, it } from "vitest";
import { insertProjectMention, projectMention } from "./project-mention";

it("recognizes standalone mentions, paths and Chinese without interpreting emails or selections", () => {
  for (const [text, query] of [["@", ""], ["分析 @src/main", "src/main"], ["\n@说明", "说明"], ["(@README", "README"]]) {
    expect(projectMention(text!, text!.length)?.query).toBe(query);
  }
  for (const text of ["a@example.com", "git@host:path", "word@src", "@with space", "@" + "x".repeat(201)]) {
    expect(projectMention(text, text.length)).toBeUndefined();
  }
  expect(projectMention("@src", 1, 4)).toBeUndefined();
});

it("replaces the whole token at the caret, preserving surrounding requirements and quoting spaces", () => {
  const text = "检查 @src/old.ts 然后解释";
  const mention = projectMention(text, 7)!;
  expect(mention).toEqual({ start: 3, end: 14, query: "src" });
  expect(insertProjectMention(text, mention, "src/new.ts")).toEqual({ text: "检查 @src/new.ts 然后解释", cursor: 14 });
  expect(insertProjectMention("@文", projectMention("@文", 2)!, "文档/说明 文件.md").text).toBe('@"文档/说明 文件.md" ');
});
