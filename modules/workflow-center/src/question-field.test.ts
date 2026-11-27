import { describe, expect, it } from "vitest";
import { elicitationWebUrl, questionFieldError } from "./question-field";
import { applyRunEvent, EMPTY_RUN_STREAM } from "./run-stream-model";

describe("MCP form validation", () => {
  const prompt = { question: "研究条件", header: "数量", options: [] };
  it("keeps tool source and typed field metadata in the run stream", () => {
    const questions = [{ ...prompt, field: { type: "integer", minimum: 1 } }];
    const source = { server: "synthetic", message: "研究条件" };
    const state = applyRunEvent(EMPTY_RUN_STREAM, { taskId: "synthetic", sequence: 1, type: "progress", data: { kind: "question", questionId: "form", questions, source } });
    expect(state.questions.form?.source).toEqual(source);
    expect(state.questions.form?.questions).toEqual(questions);
  });
  it.each(["NaN", "Infinity", "1e999", "+2", ".5", "1.5", "0", "11"])("rejects invalid integer %s", value => {
    expect(questionFieldError({ ...prompt, field: { type: "integer", minimum: 1, maximum: 10 } }, [value])).not.toBe("");
  });
  it("allows optional omission and enforces selected multi-value limits", () => {
    expect(questionFieldError({ ...prompt, required: false }, [])).toBe("");
    expect(questionFieldError({ ...prompt, field: { type: "array" } }, [])).toBe("");
    expect(questionFieldError({ ...prompt, field: { type: "array", minItems: 1 } }, [])).not.toBe("");
    expect(questionFieldError({ ...prompt, field: { type: "array", maxItems: 1 } }, ["a", "b"])).not.toBe("");
    expect(questionFieldError({ ...prompt, field: { type: "integer", minimum: 1, maximum: 10 } }, ["2"])).toBe("");
  });
  it.each([
    ["email", "wrong"], ["uri", "relative/path"], ["uri", "https://example.com/has space"],
    ["date", "2026-02-30"], ["date-time", "2026-02-30T12:00:00Z"], ["date-time", "2026-11-11T12:00:00"],
  ])("rejects malformed %s", (format, value) => {
    expect(questionFieldError({ ...prompt, field: { type: "string", format } }, [value!])).not.toBe("");
  });
});

describe("tool URL flows", () => {
  it.each(["https://example.com/authorize?state=once%2Bonly#step", "http://127.0.0.1:1455/", "http://[::1]:1455/"])("preserves exact supported URL %s", url => {
    expect(elicitationWebUrl(url)).toBe(url);
  });
  it.each(["javascript:alert(1)", "data:text/html,unsafe", "file:///tmp/key", "https://user:pass@example.com/", "http://example.com/",
    "https:example.com", "https://example.com/has space", "https://example.com\\@evil.example/", "https://example.com:0/"])("does not expose %s", url => {
    expect(elicitationWebUrl(url)).toBeUndefined();
  });
});
