// Read-only connection facts. Never render cell source, errors' contents, or outputs.
import type { NotebookSession } from "./registry.ts";
import { sameServer } from "./touch.ts";
import type { Followed } from "./watcher.ts";

const LIMIT = 12_000;
const NOTEBOOK_LIMIT = 32;
const CELL_LIMIT = 8;
const END = "Browser identity was not inspected.\nDelivered notebook state is not proof that a browser painted a chart. Saved-only edits keep old output until explicitly run. Do not rerun expensive cells to diagnose synchronization.";

interface ObservedNotebook {
  /** The full server URL is for matching only, never for display. */
  readonly url: string;
  readonly path: string;
  readonly sessionId: string;
  readonly pairSessionId?: string;
  readonly connection: Followed["connection"];
  readonly observationError?: string;
  readonly seq: number;
  readonly attention: readonly string[];
  readonly omittedCells: number;
}

interface DiagnosticsSnapshot {
  readonly notebooks: readonly ObservedNotebook[];
  readonly omittedNotebooks: number;
}

function serverOrigin(raw: string): string {
  try {
    const { origin } = new URL(raw);
    return origin === "null" ? "unavailable" : origin;
  } catch { return "unavailable"; }
}

/** Capture the selected identities and observed document facts before any registry I/O. */
export function captureConnectionDiagnostics(followed: readonly Followed[]): DiagnosticsSnapshot {
  const notebooks = followed.slice(0, NOTEBOOK_LIMIT).map(f => {
    const unrun = new Set(f.notebook.unrunAgentCells().map(c => c.id));
    const cells = f.notebook.ordered().flatMap(c => {
      const status = [f.notebook.edited(c) || unrun.has(c.id) ? "edited-not-run" : "", c.stale ? "stale" : "", c.blocked ? "blocked" : "", c.error ? "error" : ""].filter(Boolean);
      return status.length ? [`  ${c.id}: ${status.join(", ")}`] : [];
    });
    return {
      url: f.attachment.url,
      path: f.canonicalPath ?? f.attachment.path,
      sessionId: f.attachment.sessionId,
      pairSessionId: f.attachment.pairSessionId,
      connection: f.connection,
      observationError: f.observationError,
      seq: f.notebook.seq,
      attention: cells.slice(0, CELL_LIMIT),
      omittedCells: Math.max(0, cells.length - CELL_LIMIT),
    };
  });
  return { notebooks, omittedNotebooks: Math.max(0, followed.length - NOTEBOOK_LIMIT) };
}

/** Format a captured observation alongside the registry listing; undefined means lookup failed. */
export function connectionDiagnostics(snapshot: DiagnosticsSnapshot, sessions: readonly NotebookSession[] | undefined): string {
  const lines = [sessions ? "Registry: available" : "Registry: unavailable"];
  for (const f of snapshot.notebooks) {
    const matches = sessions?.filter(s => sameServer(s.url, f.url) && s.path === f.path);
    lines.push(`Notebook: ${f.path}`,
      `  Server: ${serverOrigin(f.url)}`,
      `  Selected routing ID: ${f.sessionId}; stable ID: ${f.pairSessionId ?? "unavailable"}`,
      `  Listed kernels: ${matches ? matches.map(s => `${s.sessionId} (stable: ${s.pairSessionId ?? "unavailable"})`).join(", ") || "none" : "unavailable"}`,
      `  Connection: ${f.connection}${f.observationError ? `; observation error: ${f.observationError}` : ""}`,
      `  Observed document sequence: ${f.seq}`,
      ...f.attention,
      ...(f.omittedCells ? [`  ${f.omittedCells} attention cells omitted`] : []));
  }
  if (snapshot.omittedNotebooks) lines.push(`${snapshot.omittedNotebooks} notebooks omitted (${NOTEBOOK_LIMIT} notebook limit)`);
  // Reserve room for an explicit count and the mandatory limitation, even with unusually long IDs.
  const kept: string[] = [];
  for (const line of lines) {
    if (Array.from([...kept, line].join("\n") + `\n${lines.length} diagnostic lines omitted (size limit)\n${END}`).length > LIMIT) break;
    kept.push(line);
  }
  if (kept.length < lines.length) kept.push(`${lines.length - kept.length} diagnostic lines omitted (size limit)`);
  return [...kept, END].join("\n");
}
