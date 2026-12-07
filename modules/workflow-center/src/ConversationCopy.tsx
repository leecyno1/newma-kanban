import { useEffect, useRef, useState, type RefObject } from "react";

export function CopyText({ text, label, buttonText = "复制", selectionFallback }: {
  text: string; label: string; buttonText?: string; selectionFallback?: RefObject<HTMLTextAreaElement | null>;
}) {
  const [feedback, setFeedback] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    clearTimeout(timer.current);
    try { await navigator.clipboard.writeText(text); setFeedback("已复制"); }
    catch {
      const field = selectionFallback?.current;
      if (field && field.value === text) {
        field.focus();
        field.select();
        setFeedback("已选中草稿副本，请按 ⌘/Ctrl+C 复制。");
        return;
      }
      setFeedback("复制失败，请手动选择");
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setFeedback(""), 1800);
  }
  return <>
    <button type="button" className="kb-copy" aria-label={label} onClick={() => void copy()}>{selectionFallback ? buttonText : feedback || buttonText}</button>
    {selectionFallback && <span role="status">{feedback}</span>}
  </>;
}
