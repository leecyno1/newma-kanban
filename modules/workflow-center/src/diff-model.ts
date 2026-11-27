export type DiffKind = "add" | "delete" | "context" | "hunk" | "meta";
export interface DiffLine { kind: DiffKind; text: string; oldLine?: number; newLine?: number }
export interface DiffRow { kind: DiffKind; text?: string; source?: DiffLine; left?: DiffLine; right?: DiffLine }
export interface DiffHunkContext { oldLine: number; newLine: number; oldRemaining: number; newRemaining: number }

export function parseDiff(diff: string, initial?: DiffHunkContext | null) {
  const lines: DiffLine[] = [];
  let old = 0, next = 0, oldLeft = 0, nextLeft = 0, active = false, combined = false;
  if (initial && [initial.oldLine, initial.newLine, initial.oldRemaining, initial.newRemaining].every(value => Number.isSafeInteger(value) && value >= 0)
    && (initial.oldRemaining > 0 || initial.newRemaining > 0)
    && (!initial.oldRemaining || initial.oldLine > 0) && (!initial.newRemaining || initial.newLine > 0)
    && Number.isSafeInteger(initial.oldLine + initial.oldRemaining) && Number.isSafeInteger(initial.newLine + initial.newRemaining)) {
    old = initial.oldLine; next = initial.newLine; oldLeft = initial.oldRemaining; nextLeft = initial.newRemaining; active = true;
  }
  let additions = 0, deletions = 0, unsupported = false;
  const rawLines = diff.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    if (!raw && i === rawLines.length - 1) continue;
    if (raw.startsWith("diff --git ")) { active = false; combined = false; }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (hunk) {
      old = Number(hunk[1]); next = Number(hunk[3]); oldLeft = Number(hunk[2] ?? 1); nextLeft = Number(hunk[4] ?? 1);
      active = true; combined = false; lines.push({ kind: "hunk", text: raw }); continue;
    }
    if (raw.startsWith("@@@")) { combined = true; unsupported = true; }
    const prefix = raw[0];
    if (active && !combined && (prefix === "+" && nextLeft > 0 || prefix === "-" && oldLeft > 0 || prefix === " " && oldLeft > 0 && nextLeft > 0)) {
      const line: DiffLine = { kind: prefix === "+" ? "add" : prefix === "-" ? "delete" : "context", text: raw.slice(1) };
      if (prefix !== "+") { line.oldLine = old++; oldLeft--; }
      if (prefix !== "-") { line.newLine = next++; nextLeft--; }
      if (prefix === "+") additions++; if (prefix === "-") deletions++;
      lines.push(line); if (!oldLeft && !nextLeft) active = false;
    } else if (!combined && !active && !raw.startsWith("--- ") && !raw.startsWith("+++ ") && ["+", "-", " "].includes(prefix || "")) {
      const kind = prefix === "+" ? "add" : prefix === "-" ? "delete" : "context";
      lines.push({ kind, text: raw.slice(1) });
      if (kind === "add") additions++; if (kind === "delete") deletions++;
    } else lines.push({ kind: "meta", text: raw });
  }
  return { lines, additions, deletions, unsupported, numbered: lines.some(line => line.oldLine !== undefined || line.newLine !== undefined) };
}

export function diffRows(lines: DiffLine[], split: boolean): DiffRow[] {
  if (!split) return lines.map(line => ["meta", "hunk"].includes(line.kind) ? { kind: line.kind, text: line.text, source: line }
    : { kind: line.kind, left: line, right: line });
  const rows: DiffRow[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i]!;
    if (line.kind === "delete" || line.kind === "add") {
      const removed: DiffLine[] = [], added: DiffLine[] = [];
      while (i < lines.length && ["delete", "add"].includes(lines[i]!.kind)) {
        const change = lines[i++]!; (change.kind === "delete" ? removed : added).push(change);
      }
      for (let j = 0; j < Math.max(removed.length, added.length); j++) rows.push({ kind: "context", left: removed[j], right: added[j] });
    } else {
      rows.push(["meta", "hunk"].includes(line.kind) ? { kind: line.kind, text: line.text, source: line } : { kind: line.kind, left: line, right: line }); i++;
    }
  }
  return rows;
}
