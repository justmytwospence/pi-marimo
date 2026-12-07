// A read-only subscription to a marimo notebook's host event stream
// (GET /api/marimo/v1/notebooks/{id}/events).
//
// The stream opens with a snapshot (notebook, cell, document, analysis, runtime, attachment, run,
// execution, output, console and variable events), then `ready`, then live events. marimo 0.26 reports
// a cell's results as `execution`, `output` and `console` events; the `marimo` events carry what the
// kernel sends besides (variables, variable values, document transactions, function-call results).
// SessionDecoder turns these into the `{op, data}` messages NotebookState applies: a `kernel-ready`
// built from the snapshot, then `cell-op`s. The host stream never sends marimo's own `kernel-ready`, so
// widget values a browser set before we connected are not known until they change.

import type { Cancellable, Io, StreamEnd } from "./io.ts";

export interface SseEvent {
  event?: string;
  id?: string;
  data: string;
}

/** Incremental parser for a text/event-stream body. */
export class SseParser {
  private buffer = "";

  push(chunk: string): SseEvent[] {
    this.buffer += chunk.replace(/\r\n?/g, "\n");
    const events: SseEvent[] = [];
    let end = this.buffer.indexOf("\n\n");
    while (end >= 0) {
      const block = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 2);
      let event: string | undefined;
      let id: string | undefined;
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = value;
        else if (field === "id") id = value;
        else if (field === "data") data.push(value);
      }
      if (data.length) events.push({ event, ...(id !== undefined ? { id } : {}), data: data.join("\n") });
      end = this.buffer.indexOf("\n\n");
    }
    return events;
  }
}

const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Seconds since the epoch (as `cell-op` timestamps are) from a host protocol timestamp. */
const seconds = (iso: unknown): number | undefined => {
  const ms = typeof iso === "string" ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? ms / 1000 : undefined;
};

/** A failed or skipped execution's outcome as the `marimo-error` output a `cell-op` carries. */
function outcomeErrors(outcome: Record<string, unknown>): Array<Record<string, unknown>> | undefined {
  switch (outcome.kind) {
    case "failed": {
      const error = rec(outcome.error);
      const msg = typeof error.message === "string" ? error.message : "";
      if (error.kind === "exception") return [{ type: "exception", exception_type: typeof error.name === "string" ? error.name : "Exception", msg }];
      return [{ type: typeof error.kind === "string" ? error.kind : "error", msg, ...(typeof error.name === "string" ? { name: error.name } : {}) }];
    }
    case "skipped": {
      const msg = typeof outcome.message === "string" ? outcome.message : "";
      if (outcome.reason === "upstream-stopped") return [{ type: "ancestor-stopped", msg }];
      if (outcome.reason === "upstream-failed") return [{ type: "ancestor-prevented", msg }];
      return undefined;
    }
    case "cancelled":
      return [{ type: "interruption", msg: "" }];
    default:
      return undefined;
  }
}

const CELL_STATUS: Record<string, string> = { queued: "queued", running: "running", completed: "idle" };

/** `last_executed_code` for a cell whose latest run used code other than the cell's current code. */
export const RUN_WITH_OTHER_CODE = "\u0000pi-marimo:ran-other-code";

type Msg = { op: string; data: unknown };

interface Execution {
  cellId: string;
  failed: boolean;
  fingerprint?: string;
  ms?: number;
  outputId?: string;
}

/** Decodes one notebook's host events into kernel messages. */
export class SessionDecoder {
  private cells = new Map<string, Record<string, unknown>>();
  private order: string[] = [];
  private executions = new Map<string, Execution>();
  /** Each cell's latest execution: an older one's late output is not the cell's. */
  private latest = new Map<string, string>();
  private runtime?: { id: string; status: string };
  private ready = false;
  /** What the snapshot decoded into, delivered after the `kernel-ready` built from it. */
  private queue: Msg[] = [];

  decode(event: SseEvent): Msg[] {
    let parsed: Record<string, unknown>;
    try { parsed = rec(JSON.parse(event.data)); } catch { return []; }
    if (event.event === "reset") {
      this.cells.clear(); this.order = []; this.executions.clear(); this.latest.clear();
      this.runtime = undefined; this.ready = false; this.queue = [];
      return [];
    }
    if (event.event === "ready") {
      if (this.ready) return [];
      this.ready = true;
      const queued = this.queue;
      this.queue = [];
      return [this.kernelReady(), ...queued];
    }
    const out = this.translate(event.event, parsed);
    if (this.ready) return out;
    this.queue.push(...out);
    return [];
  }

  private translate(event: string | undefined, parsed: Record<string, unknown>): Msg[] {
    switch (event) {
      case "marimo": {
        const inner = rec(parsed.marimo);
        const op = inner.op;
        // marimo's own kernel-ready is a browser's; this stream's is built from the snapshot.
        return typeof op === "string" && op !== "kernel-ready" ? [{ op, data: inner }] : [];
      }
      case "cell": {
        const cell = rec(parsed.cell);
        if (typeof cell.id === "string") this.cells.set(cell.id, cell);
        return [];
      }
      case "cell.removed":
        if (typeof parsed.id === "string") this.cells.delete(parsed.id);
        return [];
      case "document": {
        const order = rec(parsed.document).order;
        if (Array.isArray(order)) this.order = order.filter((id): id is string => typeof id === "string");
        return [];
      }
      case "runtime": {
        const runtime = rec(parsed.runtime);
        if (typeof runtime.id === "string") this.runtime = { id: runtime.id, status: String(rec(runtime.state).status ?? "") };
        return [];
      }
      case "runtime.removed":
        if (this.runtime?.id === parsed.id) this.runtime = undefined;
        return [];
      case "analysis":
        return this.analysis(rec(rec(parsed.analysis).cells));
      case "variable":
        return this.variable(rec(parsed.variable));
      case "execution":
        return this.execution(rec(parsed.execution));
      case "output":
        return this.output(rec(parsed.output), seconds(parsed.time));
      case "output.removed":
        return this.outputRemoved(parsed.id);
      case "console":
        return this.console(rec(parsed.console));
      default:
        return [];
    }
  }

  private kernelReady(): Msg {
    const ids = this.order.filter((id) => this.cells.has(id));
    const cells = ids.map((id) => this.cells.get(id)!);
    const lastCode: Record<string, string> = {};
    const lastTime: Record<string, number> = {};
    ids.forEach((id, i) => {
      const run = this.executions.get(this.latest.get(id) ?? "");
      if (!run) return;
      const cell = cells[i]!;
      if (run.fingerprint !== undefined) lastCode[id] = run.fingerprint === cell.code_fingerprint && typeof cell.code === "string" ? cell.code : RUN_WITH_OTHER_CODE;
      if (run.ms !== undefined) lastTime[id] = run.ms;
    });
    return {
      op: "kernel-ready",
      data: {
        cell_ids: ids,
        codes: cells.map((c) => (typeof c.code === "string" ? c.code : "")),
        names: cells.map((c) => (typeof c.name === "string" ? c.name : "_")),
        configs: cells.map((c) => rec(c.config)),
        last_executed_code: lastCode,
        last_execution_time: lastTime,
        ...(this.runtime?.status === "ready" ? { runtime_id: this.runtime.id } : {}),
      },
    };
  }

  /** The dataflow graph, from each cell's definitions and references. */
  private analysis(cells: Record<string, unknown>): Msg[] {
    const declared = new Map<string, Set<string>>();
    const used = new Map<string, Set<string>>();
    const add = (map: Map<string, Set<string>>, name: string, id: string) => {
      if (!map.has(name)) map.set(name, new Set());
      map.get(name)!.add(id);
    };
    for (const [id, info] of Object.entries(cells)) {
      const { defs, refs } = rec(info);
      for (const name of Array.isArray(defs) ? defs : []) if (typeof name === "string") add(declared, name, id);
      for (const name of Array.isArray(refs) ? refs : []) if (typeof name === "string") add(used, name, id);
    }
    const variables = [...declared.keys()].sort().map((name) => ({
      name,
      declared_by: [...declared.get(name)!].sort(),
      used_by: [...(used.get(name) ?? [])].sort(),
    }));
    return [{ op: "variables", data: { variables } }];
  }

  private variable(variable: Record<string, unknown>): Msg[] {
    if (typeof variable.name !== "string" || typeof variable.preview !== "string") return [];
    return [{ op: "variable-values", data: { variables: [{ name: variable.name, value: variable.preview, datatype: typeof variable.type === "string" ? variable.type : null }] } }];
  }

  private execution(execution: Record<string, unknown>): Msg[] {
    const id = execution.id;
    const cellId = execution.cell_id;
    const state = rec(execution.state);
    const status = typeof state.status === "string" ? CELL_STATUS[state.status] : undefined;
    if (typeof id !== "string" || typeof cellId !== "string" || !status) return [];
    const known = this.executions.get(id);
    // A late event for an execution the cell has moved past.
    if (known && this.latest.get(cellId) !== id) return [];
    const entry: Execution = known ?? { cellId, failed: false, ...(typeof execution.code_fingerprint === "string" ? { fingerprint: execution.code_fingerprint } : {}) };
    if (!known) {
      this.executions.set(id, entry);
      // Bounded: a long session runs many executions.
      if (this.executions.size > 4096) this.executions.delete(this.executions.keys().next().value!);
    }
    this.latest.set(cellId, id);
    const at = seconds(status === "idle" ? state.completed_at : status === "running" ? state.started_at : execution.created_at);
    const data: Record<string, unknown> = { cell_id: cellId, status, ...(at !== undefined ? { timestamp: at } : {}) };
    // A new execution starts with an empty console, as the browser shows it.
    if (!known) data.console = [];
    if (status === "idle") {
      const started = seconds(state.started_at);
      const ended = seconds(state.completed_at);
      if (started !== undefined && ended !== undefined) entry.ms = Math.max(0, (ended - started) * 1000);
      const errors = outcomeErrors(rec(state.outcome));
      if (errors) {
        entry.failed = true;
        data.output = { channel: "marimo-error", mimetype: "application/vnd.marimo+error", data: errors, ...(at !== undefined ? { timestamp: at } : {}) };
      }
    }
    return [{ op: "cell-op", data }];
  }

  private output(output: Record<string, unknown>, at: number | undefined): Msg[] {
    const entry = typeof output.execution_id === "string" ? this.executions.get(output.execution_id) : undefined;
    if (!entry || entry.failed || this.latest.get(entry.cellId) !== output.execution_id) return [];
    if (typeof output.id === "string") entry.outputId = output.id;
    const media = output.media === null || output.media === undefined ? undefined : rec(output.media);
    const shown = media && typeof media.mimetype === "string"
      ? { channel: "output", mimetype: media.mimetype, data: media.data }
      : { channel: "output", mimetype: "text/plain", data: "" };
    return [{ op: "cell-op", data: { cell_id: entry.cellId, output: { ...shown, ...(at !== undefined ? { timestamp: at } : {}) } } }];
  }

  /** marimo removes a cell's previous output when the cell runs again; only the current output clears the cell. */
  private outputRemoved(id: unknown): Msg[] {
    if (typeof id !== "string") return [];
    for (const [cellId, executionId] of this.latest) {
      if (this.executions.get(executionId)?.outputId === id) {
        return [{ op: "cell-op", data: { cell_id: cellId, output: { channel: "output", mimetype: "text/plain", data: "" } } }];
      }
    }
    return [];
  }

  private console(item: Record<string, unknown>): Msg[] {
    const entry = typeof item.execution_id === "string" ? this.executions.get(item.execution_id) : undefined;
    if (!entry || this.latest.get(entry.cellId) !== item.execution_id) return [];
    const content = rec(item.content);
    let line: Record<string, unknown> | undefined;
    if (content.kind === "text" && typeof content.text === "string") {
      line = { channel: content.stream === "stderr" ? "stderr" : "stdout", mimetype: "text/plain", data: content.text };
    } else if (content.kind === "media") {
      const media = rec(content.media);
      if (typeof media.mimetype === "string") line = { channel: "media", mimetype: media.mimetype, data: media.data };
    }
    return line ? [{ op: "cell-op", data: { cell_id: entry.cellId, console: line } }] : [];
  }
}

export type StreamResult =
  /** "closed": we ended the observation (no kernel, or it stopped or restarted). "ended": the stream dropped. */
  | { kind: "closed" | "ended" | "http-error"; code?: number; reason?: string }
  | { kind: "identity-mismatch"; reason: string }
  | { kind: "handshake-timeout"; reason: string };

export interface NotebookStreamOptions {
  io: Io;
  host: { url: string; token: string };
  notebookId: string;
  /** The runtime the caller selected; a different one ready on the notebook is refused. */
  expectedRuntimeId?: string;
  /** Deadline for the snapshot to end, independent of keepalive traffic. Defaults to 15 s. */
  readyTimeoutMs?: number;
  onMessage: (op: string, data: unknown) => void;
}

/** Whether a host event says the runtime we observe is going away or was replaced. */
function runtimeGone(event: SseEvent, runtimeId: string): boolean {
  if (event.event !== "runtime" && event.event !== "runtime.removed") return false;
  let data: Record<string, unknown>;
  try { data = rec(JSON.parse(event.data)); } catch { return false; }
  if (event.event === "runtime.removed") return data.id === runtimeId;
  const runtime = rec(data.runtime);
  const status = rec(runtime.state).status;
  return runtime.id !== runtimeId || status === "stopping" || status === "ended";
}

export function streamNotebook(options: NotebookStreamOptions): Cancellable<StreamResult> {
  const parser = new SseParser();
  const decoder = new SessionDecoder();
  let readyRuntime: string | undefined;
  let stream: Cancellable<StreamEnd> | undefined;
  let readyTimer: Cancellable<void> | undefined;
  let settled = false;
  let resolveDone!: (result: StreamResult) => void;
  let rejectDone!: (error: unknown) => void;
  const done = new Promise<StreamResult>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  const clearReadyTimer = () => {
    const timer = readyTimer;
    readyTimer = undefined;
    timer?.cancel();
  };
  const settle = () => {
    if (settled) return false;
    settled = true;
    clearReadyTimer();
    return true;
  };
  const close = (result: StreamResult) => {
    if (!settle()) return;
    // A transport can remain pending after cancellation. Report the local
    // result and ignore callbacks without waiting for its teardown.
    resolveDone(result);
    stream?.cancel();
  };
  const cancel = () => close({ kind: "ended" });
  stream = options.io.stream(
    `${options.host.url}/notebooks/${encodeURIComponent(options.notebookId)}/events`,
    { Accept: "text/event-stream", Authorization: `Bearer ${options.host.token}` },
    (text) => {
      if (settled) return;
      for (const event of parser.push(text)) {
        if (settled) return;
        if (readyRuntime !== undefined && runtimeGone(event, readyRuntime)) {
          close({ kind: "closed", reason: "Notebook kernel stopped or restarted." });
          return;
        }
        for (const m of decoder.decode(event)) {
          if (settled) return;
          if (m.op === "kernel-ready") {
            const runtimeId = rec(m.data).runtime_id;
            if (typeof runtimeId !== "string") {
              close({ kind: "closed", reason: "Notebook has no running kernel." });
              return;
            }
            if (options.expectedRuntimeId !== undefined && runtimeId !== options.expectedRuntimeId) {
              close({ kind: "identity-mismatch", reason: "Notebook kernel changed before observation connected." });
              return;
            }
            readyRuntime = runtimeId;
            clearReadyTimer();
          }
          options.onMessage(m.op, m.data);
        }
      }
    },
  );
  void stream.done.then(
    end => { if (settle()) resolveDone(end.ok ? { kind: "ended" } : { kind: "http-error", code: end.status }); },
    error => { if (settle()) rejectDone(error); },
  );
  // A host may hand us text synchronously, before it returns the handle.
  if (settled) stream.cancel();
  else if (readyRuntime === undefined) {
    const timer = options.io.sleep(options.readyTimeoutMs ?? 15_000);
    readyTimer = timer;
    void timer.done.then(() => {
      if (readyTimer !== timer) return;
      close({ kind: "handshake-timeout", reason: "Notebook observation timed out waiting for the notebook's snapshot." });
    });
  }
  return { done, cancel };
}
