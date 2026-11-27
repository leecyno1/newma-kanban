import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ConversationMarkdown } from "./ConversationMarkdown";
import { inlineFileReference, isArtifactReference, isFileReference } from "./file-reference";

describe("inline code locations", () => {
  it("recognizes complete literal file paths and normalizes review line ranges", () => {
    for (const path of ["src/main.ts", "README.md", "./src/main.ts:3:4", "src/main.ts#L2C3-L4C6", "/work/中文 文件.ts:3", "/work/rate%plan.ts:3"]) {
      expect(inlineFileReference(path)).toBe(path);
    }
    expect(inlineFileReference("src/main.ts:2-4")).toBe("src/main.ts#L2-L4");
    expect(inlineFileReference("file:///work/my%20file.ts#L2C3")).toBe("/work/my file.ts#L2C3");
    expect(inlineFileReference("file://remote/work/main.ts")).toBeUndefined();
    for (const code of ["const value = 1", "cat src/main.ts", "https://example.com/main.ts:2", "javascript:main.ts", "//host/main.ts", "src/main.ts\n", " src/main.ts", "array[0]"]) {
      expect(inlineFileReference(code)).toBeUndefined();
    }
  });
  it("keeps inline code inert when no project file reader is connected", () => {
    const html = renderToStaticMarkup(<ConversationMarkdown text={"`src/main.ts:2`"} />);
    expect(html).toContain("<code>src/main.ts:2</code>");
    expect(html).not.toContain("<button");
  });
});

describe("conversation artifact links", () => {
  it("recognizes local PDF and Office outputs without intercepting web URLs", () => {
    for (const path of ["/work/报告.pdf", "./results/slide.pptx", "file:///work/table.xlsx", "notes.docx"]) {
      expect(isArtifactReference(path)).toBe(true);
      expect(isFileReference(path)).toBe(true);
    }
    for (const path of ["https://example.org/report.pdf", "//example.org/report.pdf", "javascript:alert(1)", "README.md", "bad.pdf?token=x"]) {
      expect(isArtifactReference(path)).toBe(false);
    }
  });

  it("renders a local output as an in-app reference, while a web PDF remains a web link", () => {
    const html = renderToStaticMarkup(<ConversationMarkdown text={'[报告](</work/报告.pdf>) [PPT](</work/报告.pptx>) [网页](https://example.org/report.pdf)'} />);
    expect(html.match(/class="kb-file-reference"/g)).toHaveLength(2);
    expect(html).toContain('href="https://example.org/report.pdf"');
    expect(html).not.toContain('href="/work/');
  });
});
