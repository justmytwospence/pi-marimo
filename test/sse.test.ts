import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import type { Io, StreamEnd } from "../src/core/io.js";
import { nodeIo } from "../src/core/node-io.js";
import { NotebookState } from "../src/core/notebook.js";
import { RUN_WITH_OTHER_CODE, SessionDecoder, SseParser, streamNotebook } from "../src/core/sse.js";
import { frame, marimo, snapshot } from "./host-frames.js";

const ev = (event: string | undefined, data: unknown) => ({ ...(event ? { event } : {}), data: JSON.stringify(data) });

describe("SseParser", () => {
  test("keeps event ids", () => {
    expect(new SseParser().push("id: e-1\nevent: ready\ndata: {}\n\n")).toEqual([{ event: "ready", id: "e-1", data: "{}" }]);
  });
});

describe("SessionDecoder", () => {
  test("kernel-ready is built from the snapshot at `ready`, and what the snapshot decoded follows it", () => {
    const d = new SessionDecoder();
    expect(d.decode(ev("cell", { cell: { id: "a", code: "x = 1", name: "_", config: { hide_code: true }, code_fingerprint: "fa" } }))).toEqual([]);
    d.decode(ev("cell", { cell: { id: "b", code: "y = x", name: "named", config: {}, code_fingerprint: "fb" } }));
    d.decode(ev("document", { document: { order: ["b", "a", "gone"] } }));
    d.decode(ev("runtime", { runtime: { id: "rt-1", state: { status: "ready" } } }));
    d.decode(ev("execution", { execution: { id: "e1", cell_id: "a", code_fingerprint: "fa", state: { status: "completed", started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:00:02Z", outcome: { kind: "succeeded" } } } }));
    d.decode(ev("execution", { execution: { id: "e2", cell_id: "b", code_fingerprint: "older", state: { status: "completed", started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:00:01Z", outcome: { kind: "succeeded" } } } }));
    const out = d.decode(ev("ready", {}));
    expect(out.map((m) => m.op)).toEqual(["kernel-ready", "cell-op", "cell-op"]);
    expect(out[0]).toMatchObject({ op: "kernel-ready", data: {
      cell_ids: ["b", "a"], codes: ["y = x", "x = 1"], names: ["named", "_"], configs: [{}, { hide_code: true }], runtime_id: "rt-1",
      last_executed_code: { a: "x = 1", b: RUN_WITH_OTHER_CODE }, last_execution_time: { a: 2000, b: 1000 },
    } });
    // After `ready` messages pass straight through.
    expect(d.decode(ev("marimo", { marimo: { op: "completed-run", run_id: null } }))).toEqual([{ op: "completed-run", data: { op: "completed-run", run_id: null } }]);
  });
  test("a snapshot of a notebook without a ready kernel has no runtime id", () => {
    const d = new SessionDecoder();
    d.decode(ev("runtime", { runtime: { id: "rt-1", state: { status: "starting" } } }));
    expect((d.decode(ev("ready", {}))[0]!.data as Record<string, unknown>).runtime_id).toBeUndefined();
  });
  test("marimo's own kernel-ready, other events and bad JSON are ignored; cell.removed drops a buffered cell", () => {
    const d = new SessionDecoder();
    d.decode(ev("cell", { cell: { id: "a", code: "1" } }));
    d.decode(ev("document", { document: { order: ["a"] } }));
    d.decode(ev("cell.removed", { id: "a" }));
    d.decode(ev("marimo", { marimo: { op: "kernel-ready", cell_ids: ["z"] } }));
    expect(d.decode(ev("run", { run: {} }))).toEqual([]);
    expect(d.decode({ event: "marimo", data: "{nope" })).toEqual([]);
    const [ready, ...rest] = d.decode(ev("ready", {}));
    expect(ready!.data).toMatchObject({ cell_ids: [] });
    expect(rest).toEqual([]);
  });
  test("analysis becomes the dataflow graph, and a variable's preview its value", () => {
    const d = new SessionDecoder();
    d.decode(ev("ready", {}));
    expect(d.decode(ev("analysis", { analysis: { cells: { b: { defs: ["y"], refs: ["x"] }, a: { defs: ["x"], refs: [] }, c: { defs: [], refs: ["x", "y"] } } } }))).toEqual([
      { op: "variables", data: { variables: [
        { name: "x", declared_by: ["a"], used_by: ["b", "c"] },
        { name: "y", declared_by: ["b"], used_by: ["c"] },
      ] } },
    ]);
    expect(d.decode(ev("variable", { variable: { name: "x", preview: "1", type: "int" } }))).toEqual([{ op: "variable-values", data: { variables: [{ name: "x", value: "1", datatype: "int" }] } }]);
    expect(d.decode(ev("variable", { variable: { name: "t", preview: null, type: "table" } }))).toEqual([]);
  });
  test("output.removed clears only the cell's current output; reset returns to buffering", () => {
    const d = new SessionDecoder();
    d.decode(ev("ready", {}));
    const run = (id: string) => d.decode(ev("execution", { execution: { id, cell_id: "a", state: { status: "running", started_at: "2026-01-01T00:00:00Z" } } }));
    const show = (id: string) => d.decode(ev("output", { output: { id: `${id}:output`, execution_id: id, media: { mimetype: "text/plain", data: "1" } } }));
    run("e1"); show("e1");
    run("e2"); show("e2");
    expect(d.decode(ev("output.removed", { id: "e1:output" }))).toEqual([]);
    expect(d.decode(ev("output.removed", { id: "e2:output" }))).toEqual([{ op: "cell-op", data: { cell_id: "a", output: { channel: "output", mimetype: "text/plain", data: "" } } }]);
    d.decode(ev("reset", {}));
    expect(d.decode(ev("marimo", { marimo: { op: "alert" } }))).toEqual([]);
    expect(d.decode(ev("ready", {}))[0]!.op).toBe("kernel-ready");
  });
});

describe("host session fixture", () => {
  test("builds a ready notebook", () => {
    const nb = new NotebookState();
    const decoder = new SessionDecoder();
    for (const event of new SseParser().push(readFileSync(new URL("./fixtures/host-session.sse", import.meta.url), "utf8"))) {
      for (const m of decoder.decode(event)) nb.apply(m.op, m.data);
    }
    expect(nb.ready).toBe(true);
    expect(nb.order).toEqual(["Hbol", "MJUe", "vblA", "bkHC"]);
    expect(nb.cells.get("vblA")!.code).toContain("time.sleep(1)");
    expect(nb.cells.get("MJUe")!.output?.text).toContain("Loading");
    expect(nb.defs.get("vblA")).toContain("y");
  });
});

describe("streamNotebook", () => {
  const mismatch = { kind: "identity-mismatch", reason: "Notebook kernel changed before observation connected." };
  const host = { url: "http://x/api/marimo/v1", token: "tok" };
  const opened = (runtime = "rt-1") => snapshot({ notebookId: "nb-1", runtimeId: runtime, cells: [{ id: "a", code: "x = 1" }] });
  const cell = marimo("cell-op", { cell_id: "a", status: "running" });
  function fixture(expectedRuntimeId?: string, sync?: string, cancelBehavior: "end" | "reject" | "pending" = "end", readyTimeoutMs?: number) {
    let emit!: (text: string) => void;
    let end!: (result: StreamEnd) => void;
    let reject!: (error: unknown) => void;
    const done = new Promise<StreamEnd>((resolve, no) => { end = resolve; reject = no; });
    const cancel = vi.fn(() => {
      if (cancelBehavior === "reject") reject(new Error("cancelled"));
      else if (cancelBehavior === "end") end({ ok: true });
    });
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const io = {
      sleep: nodeIo().sleep,
      stream: (url: string, headers: Record<string, string>, feed: (text: string) => void) => {
        requests.push({ url, headers });
        emit = feed;
        if (sync) emit(sync);
        return { done, cancel };
      },
    } satisfies Pick<Io, "stream" | "sleep">;
    const onMessage = vi.fn();
    const stream = streamNotebook({ io: io as Io, host, notebookId: "nb/1", expectedRuntimeId, readyTimeoutMs, onMessage });
    return { stream, emit, onMessage, cancel, end, requests };
  }

  test("asks the notebook's event stream with the host bearer", () => {
    const { requests, stream } = fixture("rt-1");
    expect(requests).toEqual([{ url: "http://x/api/marimo/v1/notebooks/nb%2F1/events", headers: { Accept: "text/event-stream", Authorization: "Bearer tok" } }]);
    stream.cancel();
  });

  test("nothing leaves the stream before the snapshot ends; then kernel-ready, then what came before it", async () => {
    const { stream, emit, onMessage, cancel } = fixture("rt-1");
    emit(cell + marimo("completed-run"));
    expect(onMessage).not.toHaveBeenCalled();
    emit(opened() + cell);
    expect(onMessage.mock.calls.map(([op]) => op)).toEqual(["kernel-ready", "cell-op", "completed-run", "cell-op"]);
    expect(onMessage).toHaveBeenNthCalledWith(1, "kernel-ready", expect.objectContaining({ runtime_id: "rt-1", cell_ids: ["a"], codes: ["x = 1"] }));
    expect(cancel).not.toHaveBeenCalled();
    stream.cancel();
    await expect(stream.done).resolves.toEqual({ kind: "ended" });
  });

  test("a different runtime than the expected one is refused with no replay", async () => {
    const { stream, emit, onMessage, cancel } = fixture("rt-1");
    emit(cell + opened("rt-other") + cell);
    await expect(stream.done).resolves.toEqual(mismatch);
    expect(onMessage).not.toHaveBeenCalled();
    stream.cancel();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test("without an expected runtime any ready kernel is accepted; none ready closes the stream", async () => {
    const any = fixture();
    any.emit(opened("rt-9"));
    expect(any.onMessage).toHaveBeenCalledWith("kernel-ready", expect.objectContaining({ runtime_id: "rt-9" }));
    any.stream.cancel();
    const none = fixture(undefined, snapshot({ cells: [], status: "starting" }));
    await expect(none.stream.done).resolves.toEqual({ kind: "closed", reason: "Notebook has no running kernel." });
    expect(none.onMessage).not.toHaveBeenCalled();
  });

  test("a synchronous mismatch safely cancels precisely once even if the host rejects on cancel", async () => {
    const { stream, onMessage, cancel } = fixture("rt-1", opened("rt-other"), "reject");
    expect(onMessage).not.toHaveBeenCalled();
    await expect(stream.done).resolves.toEqual(mismatch);
    stream.cancel();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["another runtime becomes the notebook's", frame("runtime", { runtime: { id: "rt-2", state: { status: "ready" } } })],
    ["the runtime is stopping", frame("runtime", { runtime: { id: "rt-1", state: { status: "stopping" } } })],
    ["the runtime ended", frame("runtime", { runtime: { id: "rt-1", state: { status: "ended" } } })],
    ["the runtime was removed", frame("runtime.removed", { id: "rt-1" })],
  ])("after ready, closes when %s", async (_case, event) => {
    const { stream, emit, onMessage, cancel } = fixture("rt-1");
    emit(opened() + frame("runtime", { runtime: { id: "rt-1", state: { status: "ready" } } }));
    expect(cancel).not.toHaveBeenCalled();
    emit(event + cell);
    await expect(stream.done).resolves.toEqual({ kind: "closed", reason: "Notebook kernel stopped or restarted." });
    expect(onMessage.mock.calls.map(([op]) => op)).toEqual(["kernel-ready"]);
  });

  test.each([[undefined, 15_000], [125, 125]])("keepalives cannot prolong the ready deadline (%s)", async (override, duration) => {
    vi.useFakeTimers();
    try {
      const { stream, emit, onMessage, cancel } = fixture("rt-1", ": initial ping\n\n", "pending", override);
      await vi.advanceTimersByTimeAsync(duration - 1);
      emit(": late ping\n\n" + cell);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(stream.done).resolves.toEqual({ kind: "handshake-timeout", reason: "Notebook observation timed out waiting for the notebook's snapshot." });
      emit(opened());
      expect(onMessage).not.toHaveBeenCalled();
      stream.cancel();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  test("readiness, cancellation, and stream end clear the timer", async () => {
    vi.useFakeTimers();
    try {
      const ready = fixture("rt-1");
      expect(vi.getTimerCount()).toBe(1);
      ready.emit(opened());
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(ready.cancel).not.toHaveBeenCalled();
      ready.stream.cancel();
      await ready.stream.done;
      const cancelled = fixture("rt-1", undefined, "pending");
      cancelled.stream.cancel();
      expect(vi.getTimerCount()).toBe(0);
      const observed = vi.fn();
      void cancelled.stream.done.then(observed);
      await Promise.resolve();
      expect(observed).toHaveBeenCalledExactlyOnceWith({ kind: "ended" });
      cancelled.emit(opened());
      expect(cancelled.onMessage).not.toHaveBeenCalled();
      const ended = fixture("rt-1");
      ended.end({ ok: true });
      await expect(ended.stream.done).resolves.toEqual({ kind: "ended" });
      expect(vi.getTimerCount()).toBe(0);
      expect(ended.cancel).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  test("HTTP errors retain their status", async () => {
    const http = fixture("rt-1");
    http.end({ ok: false, status: 403 });
    await expect(http.stream.done).resolves.toEqual({ kind: "http-error", code: 403 });
    expect(http.cancel).not.toHaveBeenCalled();
  });
});
