// The notebooks marimo servers have, from each server's host catalog (GET /api/marimo/v1/events).
//
// Every `marimo edit` publishes a private host record (hosts.ts). Its catalog stream lists the
// server's projects, notebooks and runtimes, then `ready`, then changes as they happen. marimo
// announces files that appear on disk only when a stream connects, so a stream is reopened when the
// watcher is asked to rescan and now and then.

import type { Cancellable, Io } from "./io.ts";
import { normalize } from "./io.ts";
import type { HostRecord } from "./hosts.ts";
import { SseParser } from "./sse.ts";

/** A notebook with a ready kernel. `sessionId` is marimo's host consumer id, which the kernel endpoints accept. */
export interface NotebookSession {
  url: string;
  path: string;
  notebookId: string;
  runtimeId: string;
  sessionId: string;
}

export interface CatalogNotebook {
  url: string;
  notebookId: string;
  /** Absolute; undefined for an untitled notebook or one outside the workspace. */
  path?: string;
  runtime?: { id: string; status: string };
}

export interface HostCatalog {
  url: string;
  host: HostRecord;
  notebooks: CatalogNotebook[];
}

export const hostSessionId = (notebookId: string): string => `host-${notebookId}`;

/** The server's base URL, from its host record's API URL. */
export const serverUrlOf = (host: Pick<HostRecord, "url">): string => host.url.replace(/\/api\/marimo\/v1\/?$/u, "");

/** The notebooks of these catalogs that have a ready kernel and a file. */
export function sessionsOf(catalogs: readonly HostCatalog[]): NotebookSession[] {
  return catalogs.flatMap((c) => c.notebooks.flatMap((n) => n.path && n.runtime?.status === "ready"
    ? [{ url: c.url, path: n.path, notebookId: n.notebookId, runtimeId: n.runtime.id, sessionId: hostSessionId(n.notebookId) }]
    : []));
}

const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

interface State {
  projects: Map<string, string | null>;
  notebooks: Map<string, { projectId: string; path: string | null }>;
  runtimes: Map<string, { id: string; status: string }>;
}

const emptyState = (): State => ({ projects: new Map(), notebooks: new Map(), runtimes: new Map() });

interface Entry {
  host: HostRecord;
  url: string;
  /** What has been announced, before `ready`. */
  building: State;
  state: State;
  reachedReady: boolean;
  openedAt: number;
  stream?: Cancellable<unknown>;
  retry?: Cancellable<void>;
  /** Resolves when the stream first reaches `ready` or ends. */
  settled: Promise<void>;
  settle: () => void;
  disposed: boolean;
}

export class HostCatalogs {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly io: Io,
    private readonly findHosts: () => Promise<HostRecord[]>,
    private readonly onChange: () => void,
    private readonly rescanMs = 60_000,
  ) {}

  /** Follow the hosts that exist now; reopen streams on `rescan` or when they are old. */
  async sync(rescan = false): Promise<void> {
    const hosts = await this.findHosts();
    const now = Date.now();
    const keep = new Set(hosts.map((h) => h.file));
    for (const [file, entry] of this.entries) {
      if (keep.has(file)) continue;
      this.close(entry);
      this.entries.delete(file);
      this.onChange();
    }
    const opened: Promise<void>[] = [];
    for (const host of hosts) {
      const known = this.entries.get(host.file);
      if (known && !rescan && now - known.openedAt < this.rescanMs) continue;
      if (known) this.close(known);
      const entry = this.open(host, known?.state, known?.reachedReady ?? false);
      this.entries.set(host.file, entry);
      opened.push(entry.settled);
    }
    // Never left waiting on a host that does not answer.
    await Promise.all(opened.map((p) => Promise.race([p, this.io.sleep(2000).done])));
  }

  list(): HostCatalog[] {
    return [...this.entries.values()].filter((e) => e.reachedReady).map((e) => this.catalogOf(e)).sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  }

  dispose(): void {
    for (const entry of this.entries.values()) this.close(entry);
    this.entries.clear();
  }

  private catalogOf(entry: Entry): HostCatalog {
    const { projects, notebooks, runtimes } = entry.state;
    return {
      url: entry.url,
      host: entry.host,
      notebooks: [...notebooks].map(([notebookId, n]) => {
        const root = projects.get(n.projectId);
        const runtime = runtimes.get(notebookId);
        return { url: entry.url, notebookId, ...(root && n.path ? { path: normalize(`${root}/${n.path}`) } : {}), ...(runtime ? { runtime } : {}) };
      }),
    };
  }

  private close(entry: Entry): void {
    entry.disposed = true;
    entry.stream?.cancel();
    entry.retry?.cancel();
    entry.settle();
  }

  private open(host: HostRecord, previous: State | undefined, reachedReady: boolean): Entry {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const entry: Entry = {
      host, url: serverUrlOf(host), building: emptyState(), state: previous ?? emptyState(), reachedReady,
      openedAt: Date.now(), settled, settle, disposed: false,
    };
    void this.run(entry);
    return entry;
  }

  private async run(entry: Entry): Promise<void> {
    while (!entry.disposed) {
      entry.building = emptyState();
      let live = false;
      const parser = new SseParser();
      const stream = this.io.stream(
        `${entry.host.url}/events?kinds=project,notebook,runtime`,
        { Authorization: `Bearer ${entry.host.token}`, Accept: "text/event-stream" },
        (text) => {
          if (entry.disposed) return;
          for (const event of parser.push(text)) {
            let data: Record<string, unknown>;
            try { data = rec(JSON.parse(event.data)); } catch { continue; }
            if (event.event === "reset") { entry.building = emptyState(); live = false; continue; }
            if (event.event === "ready") {
              entry.state = entry.building;
              entry.reachedReady = true;
              live = true;
              entry.settle();
              this.onChange();
              continue;
            }
            if (this.apply(entry.building, event.event, data) && live) this.onChange();
          }
        },
      );
      entry.stream = stream;
      await stream.done.catch(() => undefined);
      entry.stream = undefined;
      entry.settle();
      if (entry.disposed) return;
      // The host may not be listening yet, or may have restarted: keep what was known and try again.
      const retry = this.io.sleep(1000);
      entry.retry = retry;
      await retry.done;
      entry.retry = undefined;
    }
  }

  private apply(state: State, event: string | undefined, data: Record<string, unknown>): boolean {
    switch (event) {
      case "project": {
        const project = rec(data.project);
        if (typeof project.id !== "string") return false;
        state.projects.set(project.id, typeof project.root === "string" ? project.root : null);
        return true;
      }
      case "project.removed":
        return typeof data.id === "string" && state.projects.delete(data.id);
      case "notebook": {
        const notebook = rec(data.notebook);
        if (typeof notebook.id !== "string") return false;
        state.notebooks.set(notebook.id, { projectId: String(notebook.project_id ?? ""), path: typeof notebook.path === "string" ? notebook.path : null });
        return true;
      }
      case "notebook.removed":
        if (typeof data.id !== "string") return false;
        state.runtimes.delete(data.id);
        return state.notebooks.delete(data.id);
      case "runtime": {
        const runtime = rec(data.runtime);
        if (typeof runtime.id !== "string" || typeof runtime.notebook_id !== "string") return false;
        state.runtimes.set(runtime.notebook_id, { id: runtime.id, status: String(rec(runtime.state).status ?? "") });
        return true;
      }
      case "runtime.removed": {
        for (const [notebookId, runtime] of state.runtimes) if (runtime.id === data.id) return state.runtimes.delete(notebookId);
        return false;
      }
      default:
        return false;
    }
  }
}
