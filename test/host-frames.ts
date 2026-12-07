// Frames of marimo 0.26's host event streams, for tests that stand in for a server.

export const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
export const marimo = (op: string, data: Record<string, unknown> = {}): string => frame("marimo", { marimo: { op, ...data } });

export interface FrameCell { id: string; code?: string; name?: string; config?: Record<string, unknown> }

/** A notebook's snapshot: its cells in order, a ready runtime, then `ready` (what a client gets on connecting). */
export function snapshot(options: { notebookId?: string; runtimeId?: string; cells: FrameCell[]; status?: string; /** Frames between the runtime and `ready`, such as a past run's executions. */ before?: string }): string {
  const { notebookId = "nb-fixture", runtimeId = "rt-fixture", cells, status = "ready", before = "" } = options;
  return [
    frame("notebook", { notebook: { id: notebookId, name: "nb", project_id: "proj", path: "nb.py" } }),
    ...cells.map((c) => frame("cell", { cell: { id: c.id, code: c.code ?? "", name: c.name ?? "_", config: c.config ?? {}, code_fingerprint: `fp-${c.id}`, notebook_id: notebookId } })),
    frame("document", { document: { notebook_id: notebookId, order: cells.map((c) => c.id) } }),
    frame("runtime", { runtime: { id: runtimeId, notebook_id: notebookId, state: { status } } }),
    before,
    frame("ready", {}),
  ].join("");
}

export interface FrameNotebook { id: string; path: string; runtime?: string; status?: string }

/** A host catalog: one project rooted at `root`, its notebooks (paths relative to it) and their runtimes, then `ready`. */
export function catalog(notebooks: FrameNotebook[], root = "/w"): string {
  return [
    frame("project", { project: { id: "proj", root, name: "w", status: "indexed", operations: [] } }),
    ...notebooks.map((n) => frame("notebook", { notebook: { id: n.id, project_id: "proj", name: n.id, path: n.path.startsWith(`${root}/`) ? n.path.slice(root.length + 1) : n.path } })),
    ...notebooks.flatMap((n) => n.runtime ? [frame("runtime", { runtime: { id: n.runtime, notebook_id: n.id, state: { status: n.status ?? "ready" } } })] : []),
    frame("ready", {}),
  ].join("");
}

/** A host record, as hosts.ts reads them. */
export const hostRecord = (url: string) => ({ url: `${url}/api/marimo/v1`, token: "host-token", pid: 1, file: `/state/${url.replace(/\W+/gu, "_")}.json` });
