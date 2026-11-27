import type { QuestionPrompt } from "./run-stream-model";

/** Tool string fields are exact values, not conversational answers to normalize. */
export function questionAnswerText(question: QuestionPrompt, value = ""): string {
  return question.field?.type === "string" ? value : value.trim();
}

/** Keep the exact tool URL (including its one-time query); never auto-navigate. */
export function elicitationWebUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || value.length > 8192 || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.port === "0") return;
    if (url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return value;
  } catch { /* An invalid or unsupported tool address is not an executable link. */ }
}

/** Mirrors the standard MCP scalar constraints; the gateway validates again. */
export function questionFieldError(question: QuestionPrompt, values: string[]): string {
  const field = question.field;
  if (!values.length && question.required === false) return "";
  if (field?.type === "array") {
    if (values.length < (field.minItems ?? 0)) return `至少选择 ${field.minItems} 项`;
    if (values.length > (field.maxItems ?? 32)) return `最多选择 ${field.maxItems} 项`;
    return "";
  }
  if (!values.length || (!question.multiple && values.length !== 1)) return "请填写此项";
  const value = values[0]!;
  if (field?.type === "number" || field?.type === "integer") {
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(Number(value))) return "请填写有效数字";
    const number = Number(value);
    if (field.type === "integer" && !Number.isSafeInteger(number)) return "请填写安全范围内的整数";
    if (field.minimum !== undefined && number < field.minimum) return `不能小于 ${field.minimum}`;
    if (field.maximum !== undefined && number > field.maximum) return `不能大于 ${field.maximum}`;
  }
  if (field?.type === "string") {
    const length = [...value].length;
    if (length < (field.minLength ?? 0)) return `至少填写 ${field.minLength} 个字符`;
    if (length > (field.maxLength ?? 4000)) return `最多填写 ${field.maxLength} 个字符`;
    if (field.format === "email" && !value.includes("@")) return "请填写有效邮箱";
    if (field.format === "uri") {
      if (/[^\x21-\x7e]/.test(value)) return "请填写不含空格的完整地址";
      try { new URL(value); } catch { return "请填写完整地址"; }
    }
    if (field.format === "date" && (!/^\d{4}-\d{2}-\d{2}$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) return "日期格式：YYYY-MM-DD";
    if (field.format === "date-time" && (!/^\d{4}-\d{2}-\d{2}[tT]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[zZ]|[+-]\d{2}:\d{2})$/.test(value)
      || !Number.isFinite(Date.parse(value)) || !Number.isFinite(Date.parse(value.slice(0, 10)))
      || new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10))) return "请填写含时区的日期时间";
  }
  return "";
}
