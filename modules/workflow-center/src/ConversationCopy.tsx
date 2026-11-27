import { useEffect, useRef, useState } from "react";

export function CopyText({ text, label, buttonText = "复制" }: { text: string; label: string; buttonText?: string }) {
  const [feedback, setFeedback] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    try { await navigator.clipboard.writeText(text); setFeedback("已复制"); }
    catch { setFeedback("复制失败，请手动选择"); }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setFeedback(""), 1800);
  }
  return <button type="button" className="kb-copy" aria-label={label} onClick={() => void copy()}>{feedback || buttonText}</button>;
}
