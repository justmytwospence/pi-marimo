// A read-only (kiosk) subscription to a marimo session's message stream.
//
// Two framings exist. Released marimo (0.25.x) sends each kernel message as a plain `message` event
// `{op, data}`. marimo main sends host events: `event: marimo` carries `{marimo: {op, ...fields}}`,
// and the notebook's cells and order arrive as `cell` and `document` events before `kernel-ready`,
// which no longer lists them. From marimo 0.26 cell results no longer come as `cell-op` messages either:
// each run of a cell is an `execution` event, with `output` and `console` events for what it produced.
// SessionDecoder turns both framings into `{op, data}` messages, the host events into `cell-op`s.
//
// marimo serves the same kernel messages over /ws and /sse. A kiosk consumer
// is never the session's main consumer: it cannot edit or run code and does
// not take the notebook over from the browser. Connecting replays the
// session's current state (kernel-ready, then every cell's last messages), so
// a fresh NotebookState is complete after the replay.

import type { Cancellable, Io, StreamEnd } from "./io.ts";
import { authHeaders } from "./registry.ts";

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

/** Decodes one session stream's events, in either framing, into kernel messages. */
export class SessionDecoder {
  private cells = new Map<string, Record<string, unknown>>();
  private order: string[] = [];
  /** Host executions by id: the cell each ran, and whether it failed (its error output stands). */
  private executions = new Map<string, { cellId: string; failed: boolean }>();
  /** Each cell's latest execution: an older one's late output is not the cell's. */
  private latest = new Map<string, string>();
  /** A server that still sends `cell-op` messages reports results twice: then the host events are ignored. */
  private cellOps = false;

  decode(event: SseEvent): Array<{ op: string; data: unknown }> {
    let parsed: Record<string, unknown>;
    try { parsed = rec(JSON.parse(event.data)); } catch { return []; }
    switch (event.event) {
      case undefined:
      case "message":
        return typeof parsed.op === "string" ? [{ op: parsed.op, data: parsed.data }] : [];
      case "marimo": {
        const inner = rec(parsed.marimo);
        const op = inner.op;
        if (typeof op !== "string") return [];
        if (op === "cell-op") this.cellOps = true;
        if (op === "kernel-ready" && !Array.isArray(inner.cell_ids)) {
          const ids = this.order.filter((id) => this.cells.has(id));
          const cells = ids.map((id) => this.cells.get(id)!);
          return [{ op, data: { ...inner, cell_ids: ids, codes: cells.map((c) => (typeof c.code === "string" ? c.code : "")), names: cells.map((c) => (typeof c.name === "string" ? c.name : "_")), configs: cells.map((c) => rec(c.config)) } }];
        }
        return [{ op, data: inner }];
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
      case "execution":
        return this.cellOps ? [] : this.execution(rec(parsed.execution));
      case "output":
        return this.cellOps ? [] : this.output(rec(parsed.output), seconds(parsed.time));
      case "console":
        return this.cellOps ? [] : this.console(rec(parsed.console));
      default:
        return [];
    }
  }

  private execution(execution: Record<string, unknown>): Array<{ op: string; data: unknown }> {
    const id = execution.id;
    const cellId = execution.cell_id;
    const state = rec(execution.state);
    const status = typeof state.status === "string" ? CELL_STATUS[state.status] : undefined;
    if (typeof id !== "string" || typeof cellId !== "string" || !status) return [];
    const known = this.executions.get(id);
    // A late event for an execution the cell has moved past.
    if (known && this.latest.get(cellId) !== id) return [];
    const entry = known ?? { cellId, failed: false };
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
      const errors = outcomeErrors(rec(state.outcome));
      if (errors) {
        entry.failed = true;
        data.output = { channel: "marimo-error", mimetype: "application/vnd.marimo+error", data: errors, ...(at !== undefined ? { timestamp: at } : {}) };
      }
    }
    return [{ op: "cell-op", data }];
  }

  private output(output: Record<string, unknown>, at: number | undefined): Array<{ op: string; data: unknown }> {
    const entry = typeof output.execution_id === "string" ? this.executions.get(output.execution_id) : undefined;
    if (!entry || entry.failed || this.latest.get(entry.cellId) !== output.execution_id) return [];
    const media = output.media === null || output.media === undefined ? undefined : rec(output.media);
    const shown = media && typeof media.mimetype === "string"
      ? { channel: "output", mimetype: media.mimetype, data: media.data }
      : { channel: "output", mimetype: "text/plain", data: "" };
    return [{ op: "cell-op", data: { cell_id: entry.cellId, output: { ...shown, ...(at !== undefined ? { timestamp: at } : {}) } } }];
  }

  private console(item: Record<string, unknown>): Array<{ op: string; data: unknown }> {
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
  /** "closed": the server ended the stream with a close event. "ended": the stream dropped. */
  | { kind: "closed" | "ended" | "http-error"; code?: number; reason?: string }
  | { kind: "identity-mismatch"; reason: string }
  | { kind: "handshake-timeout"; reason: string };

export interface StreamOptions {
  io: Io;
  url: string;
  sessionId: string;
  file?: string;
  token?: string;
  expectedStableSessionId?: string;
  /** Deadline for an acceptable kernel-ready, independent of keepalive traffic. Defaults to 15 s. */
  readyTimeoutMs?: number;
  onMessage: (op: string, data: unknown) => void;
}

export function streamSession(options: StreamOptions): Cancellable<StreamResult> {
  const query: Record<string, string> = { session_id: options.sessionId, kiosk: "true" };
  if (options.file) query.file = options.file;
  if (options.token) query.access_token = options.token;
  const params = Object.entries(query).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  const parser = new SseParser();
  const decoder = new SessionDecoder();
  let expected = options.expectedStableSessionId;
  let ready = false;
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
    `${options.url}/sse?${params}`,
    { Accept: "text/event-stream", ...authHeaders(options.token) },
    (text) => {
      if (settled) return;
      for (const event of parser.push(text)) {
        if (settled) return;
        if (event.event === "close") {
          let result: StreamResult = { kind: "closed" };
          try {
            const body = JSON.parse(event.data) as { code?: number; reason?: string };
            result = { kind: "closed", code: body.code, reason: body.reason };
          } catch { /* No close metadata. */ }
          close(result);
          return;
        }
        for (const m of decoder.decode(event)) {
          if (settled) return;
          if (m.op === "kernel-ready") {
            const stable = rec(m.data).stable_session_id;
            if (expected !== undefined && stable !== expected) {
              close({ kind: "identity-mismatch", reason: "Notebook kernel changed before observation connected." });
              return;
            }
            if (typeof stable === "string" && stable.trim()) expected = stable;
            ready = true;
            clearReadyTimer();
          }
          if (ready || expected === undefined) options.onMessage(m.op, m.data);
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
  else if (!ready) {
    const timer = options.io.sleep(options.readyTimeoutMs ?? 15_000);
    readyTimer = timer;
    void timer.done.then(() => {
      if (readyTimer !== timer) return;
      close({ kind: "handshake-timeout", reason: "Notebook observation timed out waiting for kernel readiness." });
    });
  }
  return { done, cancel };
}
