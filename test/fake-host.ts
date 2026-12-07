// A stand-in for running marimo 0.26 servers, as the watcher sees them: host records, each server's
// catalog stream and each notebook's event stream. Tests feed live events through `feed`.
import { vi } from "vitest";
import type { Cancellable, Io, StreamEnd } from "../src/core/io.js";
import type { HostRecord } from "../src/core/hosts.js";
import { catalog, frame, type FrameCell, hostRecord, snapshot } from "./host-frames.js";

export interface FakeNotebook {
  id: string;
  path: string;
  /** The notebook's kernel; none when nobody has started it. */
  runtime?: string;
  status?: string;
  cells?: FrameCell[];
}

export interface FakeStream {
  url: string;
  headers: Record<string, string>;
  emit: (text: string) => void;
  end: (result?: StreamEnd) => void;
  cancel: ReturnType<typeof vi.fn>;
}

export interface FakeMarimoOptions {
  /** The directory the servers' projects are rooted at. */
  root?: string;
  /** Do not send a notebook's snapshot when its stream opens; the test sends it. */
  hold?: boolean;
  repos?: string[];
}

export class FakeMarimo {
  readonly servers = new Map<string, FakeNotebook[]>();
  readonly catalogs: FakeStream[] = [];
  readonly notebooks: FakeStream[] = [];
  readonly root: string;
  private readonly hold: boolean;
  private readonly repos: string[];

  constructor(options: FakeMarimoOptions = {}, servers: Record<string, FakeNotebook[]> = {}) {
    this.root = options.root ?? "/w";
    this.hold = options.hold ?? false;
    this.repos = options.repos ?? [];
    for (const [url, notebooks] of Object.entries(servers)) this.servers.set(url, notebooks);
  }

  /** The host records of the running servers. */
  hosts = async (): Promise<HostRecord[]> => [...this.servers.keys()].map((url) => hostRecord(url));

  serverOf(api: string): string | undefined {
    return [...this.servers.keys()].find((url) => api.startsWith(`${url}/api/marimo/v1/`));
  }

  /** The newest stream of a notebook. */
  streamOf(notebookId: string): FakeStream | undefined {
    return [...this.notebooks].reverse().find((s) => s.url.includes(`/notebooks/${encodeURIComponent(notebookId)}/events`));
  }

  /** Send live text into a notebook's newest stream. */
  feed(notebookId: string, text: string): void {
    const stream = this.streamOf(notebookId);
    if (!stream) throw new Error(`no stream for ${notebookId}`);
    stream.emit(text);
  }

  /** The snapshot a notebook stream opens with. */
  openFrames(notebookId: string): string {
    for (const notebooks of this.servers.values()) {
      const nb = notebooks.find((n) => n.id === notebookId);
      if (nb) return snapshot({ notebookId, runtimeId: nb.runtime ?? "rt-none", cells: nb.cells ?? [{ id: "a", code: "x = 1" }], ...(nb.status ? { status: nb.status } : {}) });
    }
    return "";
  }

  /** Tell every open catalog stream that a notebook's runtime changed (or `undefined`: it went away). */
  setRuntime(url: string, notebookId: string, runtime: string | undefined, status = "ready"): void {
    const nb = this.servers.get(url)?.find((n) => n.id === notebookId);
    if (!nb) return;
    const old = nb.runtime;
    nb.runtime = runtime;
    nb.status = status;
    for (const s of this.catalogs) {
      if (!s.url.startsWith(`${url}/`)) continue;
      if (old && old !== runtime) s.emit(frame("runtime.removed", { id: old }));
      if (runtime) s.emit(frame("runtime", { runtime: { id: runtime, notebook_id: notebookId, state: { status } } }));
    }
  }

  /** Replace a server's notebooks, telling its open catalog streams as marimo does. */
  replaceNotebooks(url: string, notebooks: FakeNotebook[]): void {
    const old = this.servers.get(url) ?? [];
    this.servers.set(url, notebooks);
    const rel = (path: string) => path.startsWith(`${this.root}/`) ? path.slice(this.root.length + 1) : path;
    for (const s of this.catalogs) {
      if (!s.url.startsWith(`${url}/`)) continue;
      for (const n of old) s.emit(frame("notebook.removed", { id: n.id }));
      for (const n of notebooks) {
        s.emit(frame("notebook", { notebook: { id: n.id, project_id: "proj", name: n.id, path: rel(n.path) } }));
        if (n.runtime) s.emit(frame("runtime", { runtime: { id: n.runtime, notebook_id: n.id, state: { status: n.status ?? "ready" } } }));
      }
    }
  }

  io(extra: Partial<Io> = {}): Io {
    return {
      stream: (url, headers, emit): Cancellable<StreamEnd> => {
        let end!: (r: StreamEnd) => void;
        const done = new Promise<StreamEnd>((resolve) => { end = resolve; });
        const cancel = vi.fn(() => end({ ok: true }));
        const stream: FakeStream = { url, headers, emit, end: (r = { ok: true }) => end(r), cancel };
        const server = this.serverOf(url);
        if (server && /\/events\?kinds=/u.test(url)) {
          this.catalogs.push(stream);
          queueMicrotask(() => emit(catalog((this.servers.get(server) ?? []).map((n) => ({ id: n.id, path: n.path, ...(n.runtime ? { runtime: n.runtime, status: n.status ?? "ready" } : {}) })), this.root)));
        } else if (server && /\/notebooks\/[^/]+\/events$/u.test(url)) {
          this.notebooks.push(stream);
          const id = decodeURIComponent(/\/notebooks\/([^/]+)\/events$/u.exec(url)![1]!);
          if (!this.hold) queueMicrotask(() => emit(this.openFrames(id)));
        }
        return { done, cancel };
      },
      exists: async (p: string) => !p.endsWith("/.git") || this.repos.some((r) => p === `${r}/.git`),
      realpath: async (p: string) => p,
      sleep: (ms: number): Cancellable<void> => {
        let t: ReturnType<typeof setTimeout>;
        let wake!: () => void;
        const done = new Promise<void>((r) => { wake = r; t = setTimeout(r, ms); });
        return { done, cancel: () => { clearTimeout(t); wake(); } };
      },
      ...extra,
    };
  }
}

/** An Io that asks whichever FakeMarimo is current, for tests that mock `nodeIo` once. */
export function delegatingIo(get: () => FakeMarimo): Io {
  return {
    stream: (url, headers, emit) => get().io().stream(url, headers, emit),
    exists: (p: string) => get().io().exists!(p),
    realpath: (p: string) => get().io().realpath(p),
    sleep: (ms: number) => get().io().sleep(ms),
  };
}
