// The Io of a Node or Bun host (pi, opencode).

import { access, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Cancellable, Io, StreamEnd } from "./io.ts";

export function alive(pid: unknown): boolean {
  if (typeof pid !== "number") return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** marimo main's host records (`hosts-v1`): one private JSON file per running host. */
export function hostsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32") return join(homedir(), ".marimo", "hosts-v1");
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "marimo", "hosts-v1");
}

export function nodeIo(options: { fetch?: typeof fetch } = {}): Io {
  const doFetch = options.fetch ?? fetch;
  return {
    stream(url, headers, onText): Cancellable<StreamEnd> {
      const controller = new AbortController();
      const done = (async (): Promise<StreamEnd> => {
        try {
          const response = await doFetch(url, { headers, signal: controller.signal });
          if (!response.ok || !response.body) return { ok: false, status: response.status };
          const decoder = new TextDecoder();
          const reader = response.body.getReader();
          try {
            for (;;) {
              const { value, done: end } = await reader.read();
              if (end) break;
              onText(decoder.decode(value, { stream: true }));
            }
          } finally {
            reader.releaseLock();
          }
          return { ok: true };
        } catch {
          return { ok: controller.signal.aborted };
        }
      })();
      return { done, cancel: () => controller.abort() };
    },

    async exists(path) {
      try {
        await access(path);
        return true;
      } catch {
        return false;
      }
    },

    async realpath(path) {
      try {
        return await realpath(path);
      } catch {
        return path;
      }
    },

    sleep(ms): Cancellable<void> {
      let cancel = (): void => {};
      const done = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        cancel = () => { clearTimeout(timer); resolve(); };
      });
      return { done, cancel };
    },
  };
}
