// OpenCode v1.19.4 public TUI API. Observe the selected route, never terminal text
// or session.created (which can describe a background fork).
import { realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";

export default {
  id: "newma-native-session-observer",
  async tui(api, options) {
    const path = options?.eventPath;
    if (api.app?.version !== "1.19.4" || typeof path !== "string" || !isAbsolute(path)
        || !api.lifecycle?.onDispose || api.lifecycle.signal.aborted) return;
    let previous, observedAt = 0, closed = false;
    const temporary = `${path}.${process.pid}.tmp`;
    const publish = (identity) => {
      const key = JSON.stringify(identity);
      if (key === previous) return;
      try {
        observedAt = Math.max(Date.now(), observedAt + 1);
        writeFileSync(temporary, JSON.stringify({ ...identity, observedAt }), { mode: 0o600 });
        renameSync(temporary, path);
        previous = key;
      } catch {
        try { unlinkSync(temporary); } catch {}
        // Observability must not print context or interrupt the native TUI.
      }
    };
    const sample = () => {
      if (closed || api.lifecycle.signal.aborted) return;
      let identity = { inactive: true };
      try {
        const route = api.route.current;
        const nativeId = route.name === "session" ? route.params?.sessionID : undefined;
        if (typeof nativeId === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(nativeId)) {
          const session = api.state.session.get(nativeId);
          if (session?.id === nativeId && typeof session.directory === "string" && isAbsolute(session.directory)) {
            const cwd = realpathSync(session.directory);
            if (cwd.length <= 2000) identity = { nativeId, cwd };
          }
        }
      } catch {}
      publish(identity);
    };
    sample();
    const timer = setInterval(sample, 500);
    timer.unref?.();
    api.lifecycle.onDispose(() => {
      closed = true;
      clearInterval(timer);
      publish({ inactive: true });
    });
  },
};
