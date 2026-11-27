import { Component, Suspense, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";

type ViewListener = { enter: () => void; leave?: (height: number) => void };
type Watching = { observer: IntersectionObserver; listeners: Map<Element, ViewListener>; pending: Set<Element>; dispose: () => void };
const viewports = new WeakMap<Element, Watching>();
const revealEvent = "kb:reveal-conversation";

export function watchConversationViewport(element: Element, root: Element, reveal: () => void, leave?: (height: number) => void) {
  let watching = viewports.get(root);
  if (!watching) {
    const listeners = new Map<Element, ViewListener>();
    const pending = new Set<Element>();
    let settling: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      settling = undefined;
      const visible = [...pending]; pending.clear();
      for (const target of visible) listeners.get(target)?.enter();
    };
    // A fling should not parse and mount every message it passes. Keep plain
    // text in place and enrich only the neighborhood where scrolling stops.
    const scrolling = (event: Event) => {
      if (event.target !== root) return;
      clearTimeout(settling);
      settling = setTimeout(flush, 100);
    };
    root.addEventListener("scroll", scrolling, { passive: true });
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) {
          pending.delete(entry.target);
          // The browser already computed this box for visibility. Measuring a
          // skipped content-visibility subtree here would force it to lay out.
          listeners.get(entry.target)?.leave?.(entry.boundingClientRect.height);
        }
        else if (settling !== undefined) pending.add(entry.target);
        else listeners.get(entry.target)?.enter();
      }
    }, { root, rootMargin: "600px 0px" });
    watching = { observer, listeners, pending, dispose: () => {
      clearTimeout(settling); pending.clear(); root.removeEventListener("scroll", scrolling);
    } }; viewports.set(root, watching);
  }
  const { observer, listeners, pending, dispose } = watching;
  listeners.set(element, { enter: reveal, leave }); observer.observe(element);
  return () => {
    observer.unobserve(element); listeners.delete(element); pending.delete(element);
    if (!listeners.size) { observer.disconnect(); dispose(); viewports.delete(root); }
  };
}

function Ready({ children, ready }: { children: ReactNode; ready: () => void }) {
  // This commits only after the lazy Markdown body has left Suspense.
  useLayoutEffect(ready, [ready]);
  return <>{children}</>;
}

/** Formatting is optional; one failed body must not remove the conversation or its draft. */
class RichBodyBoundary extends Component<{ children: ReactNode; fallback: ReactNode; ready: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <Ready ready={this.props.ready}>
      <small className="kb-history-note" role="status">排版暂不可用，改用原文显示</small>{this.props.fallback}
    </Ready> : this.props.children;
  }
}

/** Keep a cheap full-text body and stable message anchor; parse rich history only near the viewport. */
export function ConversationBody({ children, fallback, immediate = false }: { children: ReactNode; fallback: ReactNode; immediate?: boolean }) {
  const body = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(immediate || typeof IntersectionObserver === "undefined");
  const [ready, setReady] = useState(false);
  const reveal = useCallback(() => setMounted(true), []);
  const didRender = useCallback(() => setReady(true), []);
  useLayoutEffect(() => {
    if (immediate) { reveal(); return; }
    if (mounted || !body.current) return;
    const element = body.current, root = element.closest(".kb-messages");
    if (!root || typeof IntersectionObserver === "undefined") { reveal(); return; }
    element.addEventListener(revealEvent, reveal);
    const stop = watchConversationViewport(element, root, reveal);
    return () => { element.removeEventListener(revealEvent, reveal); stop(); };
  }, [mounted, immediate, reveal]);
  return <div ref={body} className="kb-conversation-body" data-kb-deferred={ready ? undefined : "true"}>
    {mounted || immediate ? <RichBodyBoundary fallback={fallback} ready={didRender}>
      <Suspense fallback={fallback}><Ready ready={didRender}>{children}</Ready></Suspense>
    </RichBodyBoundary> : fallback}
  </div>;
}

/** Searches wait for rich content before their final scroll; no message is removed from search. */
export function revealConversationContent(target: HTMLElement) {
  const pending = [...target.querySelectorAll<HTMLElement>('[data-kb-deferred="true"]')];
  if (target.dataset.kbDeferred === "true") pending.push(target);
  for (const body of pending) body.dispatchEvent(new Event(revealEvent));
  return pending.length === 0;
}
