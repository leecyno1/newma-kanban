import { useEffect, useRef, useState } from "react";
import type { createLocalSessionClient } from "./local-session-client";
import type { Workspace } from "./project-editor-drafts";
import { receiveLiveDocument } from "./project-disk-document";
import { notifyDrafts, verifyDraftSave } from "./project-editor-save";
import { watchProjectDisk } from "./project-disk-events";

export function useProjectDiskSync({ client, filesClient, taskId, targetId, workspace, open, path, busy, readVersion }: {
  client: ReturnType<typeof createLocalSessionClient>; filesClient: ReturnType<typeof createLocalSessionClient>;
  taskId: string; targetId: string; workspace: Workspace; open: boolean; path: string; busy: boolean; readVersion: number;
}) {
  const [revision, setRevision] = useState({ workspace, value: 0 });
  const handled = useRef(revision);
  const [failure, setFailure] = useState<{ workspace: Workspace; path: string; message: string }>();
  const [watchFailure, setWatchFailure] = useState<{ workspace: Workspace; path: string; message: string }>();
  const [visible, setVisible] = useState(document.visibilityState !== "hidden");
  const ready = workspace.files.has(path);
  useEffect(() => setFailure(undefined), [workspace, path, open, readVersion]);
  useEffect(() => {
    if (!open) return;
    const changed = () => setVisible(document.visibilityState !== "hidden");
    changed(); document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, [open]);
  useEffect(() => {
    setWatchFailure(undefined);
    if (!open || !visible || !path || !ready || !filesClient.watchProjectDocument) return;
    const controller = new AbortController();
    const changed = () => {
      if (!controller.signal.aborted) setRevision(previous => ({ workspace,
        value: previous.workspace === workspace ? previous.value + 1 : 1 }));
    };
    void filesClient.watchProjectDocument(taskId, targetId, path, workspace.files.get(path)!.disk.modified, changed, controller.signal)
      .catch(() => {
        if (!controller.signal.aborted) setWatchFailure({ workspace, path,
          message: "外部文件监测已断开；读取磁盘版本可重新连接，当前草稿保留。" });
      });
    return () => controller.abort();
  }, [open, visible, path, ready, filesClient, taskId, targetId, workspace, readVersion]);
  useEffect(() => {
    if (!open) return;
    return watchProjectDisk(client, taskId, targetId, () => setRevision(previous => ({ workspace,
      value: previous.workspace === workspace ? previous.value + 1 : 1 })));
  }, [client, taskId, targetId, workspace, open]);
  useEffect(() => {
    if (!open || !visible || !path || busy || revision.workspace !== workspace || handled.current === revision) return;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const fail = (message: string) => {
      handled.current = revision;
      setFailure({ workspace, path, message: `文件变化尚未核对：${message}，请手动读取磁盘版本。` });
    };
    // Coalesce tool/file notifications; never make the editor read-only while checking.
    const timer = setTimeout(() => {
      const previous = workspace.files.get(path), modified = previous?.disk.modified, pendingSave = previous?.unconfirmed;
      timeout = setTimeout(() => { controller.abort(); fail("读取超时"); }, 15000);
      void filesClient.projectDocument(taskId, targetId, path, controller.signal).then(value => {
        if (controller.signal.aborted) return;
        const current = workspace.files.get(path);
        if (current === previous && current?.disk.modified === modified && current?.unconfirmed === pendingSave && !current?.saving) {
          if (!(current && verifyDraftSave(workspace, current, value))) workspace.files.set(path, receiveLiveDocument(workspace, current, value));
          handled.current = revision; setFailure(undefined); notifyDrafts(workspace);
        }
      }).catch(() => { if (!controller.signal.aborted) fail("文件暂不可读"); })
        .finally(() => clearTimeout(timeout));
    }, 250);
    return () => { clearTimeout(timer); clearTimeout(timeout); controller.abort(); };
  }, [open, visible, path, busy, revision, filesClient, taskId, targetId, workspace]);
  return failure?.workspace === workspace && failure.path === path ? failure.message
    : watchFailure?.workspace === workspace && watchFailure.path === path ? watchFailure.message : "";
}
