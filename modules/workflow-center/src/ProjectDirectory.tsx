import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FileText, Folder } from "lucide-react";
import type { ProjectDirectoryPage } from "./local-session-client";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";

export type DirectoryLoader = (directory: string, offset: number, signal: AbortSignal) => Promise<ProjectDirectoryPage>;

/** Browse only the same indexed text/code files as quick-open, one directory at a time. */
export function ProjectDirectory({ load, refresh = 0, selected, choose, dismiss }: {
  load: DirectoryLoader; refresh?: number; selected: string; choose: (path: string) => void; dismiss: () => void;
}) {
  const [location, setLocation] = useState(() => ({ directory: selected.includes("/") ? selected.slice(0, selected.lastIndexOf("/")) : "", offset: 0 }));
  const [attempt, setAttempt] = useState(0);
  const { directory, offset } = location;
  const [result, setResult] = useState<{ load: DirectoryLoader; refresh: number; location: typeof location; attempt: number; page?: ProjectDirectoryPage; error?: string }>();
  const current = result?.load === load && result.refresh === refresh && result.location === location && result.attempt === attempt ? result : undefined;
  const pending = useRef<(() => void) | undefined>(undefined), root = useRef<HTMLDivElement>(null);
  const origin = useRef<Element | null>(null), ime = useImeKeyboardGuard(directory);
  const parts = directory ? directory.split("/") : [];
  function navigate(path: string, nextOffset = 0) {
    origin.current = document.activeElement;
    setLocation({ directory: path, offset: nextOffset });
  }
  useEffect(() => {
    const controller = new AbortController();
    const finish = (error: string) => { clearTimeout(timeout); controller.abort(); setResult({ load, refresh, location, attempt, error }); };
    const stop = () => finish("已取消目录读取");
    pending.current = stop;
    const timeout = setTimeout(() => finish("目录读取超时，请重试"), 15000);
    void load(directory, offset, controller.signal).then(page => {
      if (controller.signal.aborted) return;
      if (page.directory !== directory || !Array.isArray(page.entries)) throw new Error("当前连接未启用目录浏览，可继续使用文件名搜索");
      setResult({ load, refresh, location, attempt, page });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ load, refresh, location, attempt, error: error instanceof Error ? error.message : "目录暂不可读" });
    }).finally(() => { clearTimeout(timeout); if (pending.current === stop) pending.current = undefined; });
    return () => { clearTimeout(timeout); controller.abort(); if (pending.current === stop) pending.current = undefined; };
  }, [load, refresh, location, attempt, directory, offset]);
  useLayoutEffect(() => {
    const previous = origin.current;
    if (!current || !previous) return;
    origin.current = null;
    if (document.activeElement === previous || !previous.isConnected && document.activeElement === document.body)
      root.current?.querySelector<HTMLElement>("[data-directory-entry], [aria-current=page]")?.focus({ preventScroll: true });
  }, [current]);
  return <div ref={root} className="kb-project-directory" {...ime.bind} onKeyDown={event => {
    if (event.defaultPrevented || event.key !== "Escape" || !isPlainKey(event) || ime.isComposingKey(event)) return;
    event.preventDefault(); event.stopPropagation(); if (event.repeat) return;
    if (directory) navigate(parts.slice(0, -1).join("/")); else dismiss();
  }}>
    <nav className="kb-directory-breadcrumbs" aria-label="工程目录路径">
      {["", ...parts.map((_part, index) => parts.slice(0, index + 1).join("/"))].map((path, index) => <button type="button" key={path}
        aria-current={path === directory ? "page" : undefined} onClick={() => navigate(path)}>{index ? parts[index - 1] : "工程根目录"}</button>)}
      <button type="button" onClick={() => { origin.current = document.activeElement; setLocation({ directory, offset: 0 }); setAttempt(value => value + 1); }}>刷新目录</button>
    </nav>
    {!current ? <small role="status">读取目录… <button type="button" onClick={() => pending.current?.()}>取消目录读取</button></small>
      : current.error ? <small role="alert">{current.error} <button type="button" onClick={() => { origin.current = document.activeElement; setAttempt(value => value + 1); }}>重试目录读取</button></small>
      : <>
        <div className="kb-directory-entries" aria-label="目录内容">
          {current.page!.entries.map(entry => <button type="button" key={entry.path} data-directory-entry title={entry.path}
            aria-label={(entry.kind === "directory" ? "打开目录 " : "打开文件 ") + entry.path}
            aria-current={entry.kind === "file" && entry.path === selected ? "true" : undefined}
            onClick={() => entry.kind === "directory" ? navigate(entry.path) : choose(entry.path)}>
            {entry.kind === "directory" ? <Folder size={12} /> : <FileText size={12} />}<span>{entry.name}</span></button>)}
        </div>
        {!current.page!.entries.length && <small role="status">此目录没有已索引的文本/代码文件</small>}
        {(offset > 0 || current.page!.nextOffset !== null) && <div className="kb-directory-pagination">
          <button type="button" disabled={!offset} onClick={() => navigate(directory, Math.max(0, offset - 100))}>上一页目录</button>
          <small>{offset + 1}–{offset + current.page!.entries.length} / {current.page!.total}</small>
          <button type="button" disabled={current.page!.nextOffset === null} onClick={() => navigate(directory, current.page!.nextOffset!)}>下一页目录</button>
        </div>}
      </>}
    <small>仅显示已索引的文本/代码及其目录，遵循工程忽略规则 · Esc 返回上级</small>
  </div>;
}
