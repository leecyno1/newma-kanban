import { cloneElement, memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactElement } from "react";
import type { SourceConversationMessage } from "./SourceConversationMessage";
import { watchConversationViewport } from "./ConversationBody";
import { useOutlineGroup } from "./ConversationOutline";

type Message = ReactElement<ComponentProps<typeof SourceConversationMessage>>;
type Group = { id: number; items: Message[] };
const GROUP_SIZE = 40;

function sameMessage(left: Message, right: Message) {
  if (left === right) return true;
  if (left.type !== right.type || left.key !== right.key) return false;
  const keys = Object.keys(left.props) as (keyof Message["props"])[];
  return keys.length === Object.keys(right.props).length
    && keys.every(key => Object.is(left.props[key], right.props[key]));
}

/** Preserve existing parents when earlier pages arrive or a live message is appended. */
export function groupSourceMessages(items: Message[], previous: Group[]): Group[] {
  // Reply deltas and search changes normally keep the same message order.
  // Reuse those parents directly instead of rebuilding every membership map.
  if (items.length === previous.reduce((count, group) => count + group.items.length, 0)) {
    let offset = 0, aligned = true, next = previous;
    for (let g = 0; g < previous.length && aligned; g++) {
      const group = previous[g]!;
      let changed = false;
      for (let i = 0; i < group.items.length; i++) {
        const item = items[offset + i]!, old = group.items[i]!;
        if (item.key !== old.key) { aligned = false; break; }
        if (!changed && !sameMessage(item, old)) changed = true;
      }
      if (changed && aligned) {
        if (next === previous) next = previous.slice();
        next[g] = { id: group.id, items: items.slice(offset, offset + group.items.length) };
      }
      offset += group.items.length;
    }
    if (aligned) return next;
  }
  const memberships = new Map(previous.flatMap(group => group.items.map(item => [item.key, group.id] as const)));
  let nextId = Math.max(-1, ...previous.map(group => group.id)) + 1;
  const groups: Group[] = [], used = new Set<number>();
  for (const item of items) {
    const known = memberships.get(item.key), last = groups.at(-1);
    if (known !== undefined) {
      if (last?.id === known) last.items.push(item);
      else { const id = used.has(known) ? nextId++ : known; used.add(id); groups.push({ id, items: [item] }); }
    } else if (last && last.items.length < GROUP_SIZE) last.items.push(item);
    else { const group = { id: nextId++, items: [item] }; used.add(group.id); groups.push(group); }
  }
  // Parents recreate JSX when a reply grows. Keep unchanged groups stable so
  // old histories don't re-clone messages and rebuild their outline each delta.
  const oldGroups = new Map(previous.map(group => [group.id, group]));
  return groups.map(group => {
    const old = oldGroups.get(group.id);
    return old && old.items.length === group.items.length
      && old.items.every((item, index) => sameMessage(item, group.items[index]!)) ? old : group;
  });
}

const HistoryGroup = memo(function HistoryGroup({ group, tail }: { group: Group; tail: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(tail || typeof IntersectionObserver === "undefined");
  const [height, setHeight] = useState(0);
  const held = useRef(false);
  const reveal = useCallback(() => { held.current = true; setVisible(true); }, []);
  const enter = useCallback(() => { held.current = false; setVisible(true); }, []);
  const leave = useCallback((measured: number) => {
    const node = root.current;
    if (!node || held.current) return;
    const selection = node.ownerDocument.getSelection();
    if (node.contains(node.ownerDocument.activeElement) || node.querySelector('details[open], [aria-expanded="true"]')
      || selection && !selection.isCollapsed && selection.rangeCount && selection.getRangeAt(0).intersectsNode(node)) return;
    if (measured > 0) setHeight(measured);
    setVisible(false);
  }, []);
  const forced = group.items.some(item => item.props.active || item.props.streaming
    || item.props.message.tools?.some(tool => tool.status === "running" || tool.status === "pending"));
  const mounted = visible || forced;
  useLayoutEffect(() => {
    const node = root.current, viewport = node?.closest(".kb-messages");
    if (!node || !viewport || typeof IntersectionObserver === "undefined") { setVisible(true); return; }
    return watchConversationViewport(node, viewport, enter, leave);
  }, [enter, leave, mounted]);
  const prompts = useMemo(() => group.items.filter(item => item.props.message.role === "user")
    .map(item => ({ text: item.props.message.text, index: item.props.index,
      messageKey: item.props.message.id ? `${item.props.sourceId}:${item.props.message.id}`
        : item.props.message.timestamp ? JSON.stringify([item.props.message.role, item.props.message.timestamp]) : undefined })), [group.items]);
  useOutlineGroup(root, prompts, reveal);
  return <div ref={root} className="kb-source-history-group" data-kb-outline-group=""
    data-kb-message-key={`history-group:${group.id}`} data-kb-history-window={mounted ? "visible" : "placeholder"}
    style={mounted ? undefined : { height: height || group.items.length * 160 }}>
    {/* The group owns windowing. Nested message placeholders would change
        heights after search positioning and move the selected hit offscreen. */}
    {mounted && group.items.map(item => cloneElement(item, { deferLayout: false }))}
  </div>;
});

/** Keep the complete source model, but only mount nearby groups and explicit readers. */
export const SourceConversationHistory = memo(function SourceConversationHistory({ items }: { items: Message[] }) {
  const previous = useRef<Group[]>([]);
  const groups = useMemo(() => groupSourceMessages(items, previous.current), [items]);
  useLayoutEffect(() => { previous.current = groups; }, [groups]);
  return <>{groups.map((group, index) => <HistoryGroup key={group.id} group={group} tail={index === groups.length - 1} />)}</>;
});
