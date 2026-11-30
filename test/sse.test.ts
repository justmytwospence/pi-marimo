import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import type { Io, StreamEnd } from "../src/core/io.js";
import { nodeIo } from "../src/core/node-io.js";
import { NotebookState } from "../src/core/notebook.js";
import { SessionDecoder, SseParser, streamSession } from "../src/core/sse.js";

const ev = (event: string | undefined, data: unknown) => ({ ...(event ? { event } : {}), data: JSON.stringify(data) });

describe("SseParser", () => {
  test("keeps event ids", () => {
    expect(new SseParser().push("id: e-1\nevent: ready\ndata: {}\n\n")).toEqual([{ event: "ready", id: "e-1", data: "{}" }]);
  });
});

describe("SessionDecoder", () => {
  test("legacy message events unwrap op and data", () => {
    expect(new SessionDecoder().decode(ev(undefined, { op: "cell-op", data: { cell_id: "a" } }))).toEqual([{ op: "cell-op", data: { cell_id: "a" } }]);
    expect(new SessionDecoder().decode(ev("message", { op: "x", data: 1 }))).toEqual([{ op: "x", data: 1 }]);
  });
  test("marimo events carry the fields inline; kernel-ready gains the buffered cells", () => {
    const d = new SessionDecoder();
    d.decode(ev("cell", { cell: { id: "a", code: "x = 1", name: "_", config: { hide_code: true } } }));
    d.decode(ev("cell", { cell: { id: "b", code: "y = x", name: "named", config: {} } }));
    d.decode(ev("document", { document: { order: ["b", "a", "gone"] } }));
    const [ready] = d.decode(ev("marimo", { marimo: { op: "kernel-ready", ui_values: {} } }));
    expect(ready).toMatchObject({ op: "kernel-ready", data: { cell_ids: ["b", "a"], codes: ["y = x", "x = 1"], names: ["named", "_"], configs: [{}, { hide_code: true }] } });
  });
  test("kernel-ready that already lists cells passes through", () => {
    const data = { op: "kernel-ready", cell_ids: ["z"], codes: ["1"] };
    expect((new SessionDecoder().decode(ev("marimo", { marimo: data }))[0]!.data as { cell_ids: string[] }).cell_ids).toEqual(["z"]);
  });
  test("cell.removed drops a buffered cell; other events and bad JSON are ignored", () => {
    const d = new SessionDecoder();
    d.decode(ev("cell", { cell: { id: "a", code: "1" } }));
    d.decode(ev("document", { document: { order: ["a"] } }));
    d.decode(ev("cell.removed", { id: "a" }));
    expect((d.decode(ev("marimo", { marimo: { op: "kernel-ready" } }))[0]!.data as { cell_ids: string[] }).cell_ids).toEqual([]);
    expect(d.decode(ev("run", { run: {} }))).toEqual([]);
    expect(d.decode({ event: "marimo", data: "{nope" })).toEqual([]);
  });
});

describe("host session fixture (marimo main)", () => {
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

describe("streamSession", () => {
  const stable = "sess-expected";
  const mismatch = { kind: "identity-mismatch", reason: "Notebook kernel changed before observation connected." };
  function wire(op: string, data: Record<string, unknown> = {}, host = false): string {
    return host ? `event: marimo\ndata: ${JSON.stringify({ marimo: { op, ...data } })}\n\n`
      : `data: ${JSON.stringify({ op, data })}\n\n`;
  }
  function fixture(expectedStableSessionId?: string, sync?: string, cancelBehavior: "end" | "reject" | "pending" = "end", readyTimeoutMs?: number) {
    let emit!: (text: string) => void;
    let end!: (result: StreamEnd) => void;
    let reject!: (error: unknown) => void;
    const done = new Promise<StreamEnd>((resolve, no) => { end = resolve; reject = no; });
    const cancel = vi.fn(() => {
      if (cancelBehavior === "reject") reject(new Error("cancelled"));
      else if (cancelBehavior === "end") end({ ok: true });
    });
    const io = {
      sleep: nodeIo().sleep,
      stream: (_url: string, _headers: Record<string, string>, feed: (text: string) => void) => {
        emit = feed;
        if (sync) emit(sync);
        return { done, cancel };
      },
    } satisfies Pick<Io, "stream" | "sleep">;
    const onMessage = vi.fn();
    const stream = streamSession({ io: io as Io, url: "http://x", sessionId: "pi-own", expectedStableSessionId, readyTimeoutMs, onMessage });
    return { stream, emit, onMessage, cancel, end };
  }

  describe.each([false, true])("verification (host framing=%s)", host => {
    const cell = wire("cell-op", { cell_id: "a", status: "running" }, host);
    const ready = (id?: string) => wire("kernel-ready", { stable_session_id: id, ...(host ? {} : { cell_ids: ["a"] }) }, host);

    test("only the matching kernel-ready and subsequent messages leave the stream", async () => {
      const { stream, emit, onMessage, cancel } = fixture(stable);
      if (host) emit('event: cell\ndata: {"cell":{"id":"a","code":"x = 1"}}\n\nevent: document\ndata: {"document":{"order":["a"]}}\n\n');
      emit(cell);
      emit(wire("completed-run", {}, host));
      expect(onMessage).not.toHaveBeenCalled();
      emit(ready(stable) + cell);
      expect(onMessage.mock.calls.map(([op]) => op)).toEqual(["kernel-ready", "cell-op"]);
      expect(onMessage).toHaveBeenNthCalledWith(1, "kernel-ready", expect.objectContaining({ stable_session_id: stable, cell_ids: ["a"], ...(host ? { codes: ["x = 1"] } : {}) }));
      expect(cancel).not.toHaveBeenCalled();
      stream.cancel();
      await expect(stream.done).resolves.toEqual({ kind: "ended" });
    });

    test.each([undefined, "sess-other"])("rejects stable ID %j and exposes no replay", async id => {
      const { stream, emit, onMessage, cancel } = fixture(stable);
      emit(cell + ready(id) + cell);
      emit(ready(stable));
      await expect(stream.done).resolves.toEqual(mismatch);
      expect(onMessage).not.toHaveBeenCalled();
      stream.cancel();
      expect(cancel).toHaveBeenCalledTimes(1);
    });
  });

  test("a synchronous mismatch safely cancels precisely once even if the host rejects on cancel", async () => {
    const { stream, onMessage, cancel } = fixture(stable, wire("kernel-ready", { stable_session_id: "sess-other" }), "reject");
    expect(onMessage).not.toHaveBeenCalled();
    await expect(stream.done).resolves.toEqual(mismatch);
    stream.cancel();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test.each(["synchronous", "before ready", "after ready"])("settles a %s mismatch without transport teardown", async phase => {
    vi.useFakeTimers();
    try {
      const wrong = wire("kernel-ready", { stable_session_id: "sess-other" });
      const right = wire("kernel-ready", { stable_session_id: stable });
      const { stream, emit, onMessage, cancel } = fixture(stable, phase === "synchronous" ? wrong : undefined, "pending");
      if (phase === "after ready") emit(right);
      if (phase !== "synchronous") emit(wrong + wire("cell-op", { cell_id: "rejected" }));
      emit(right + wire("completed-run"));
      const observed = vi.fn();
      void stream.done.then(observed);
      await Promise.resolve(); // No clock advance and transport.done has not settled.
      expect(observed).toHaveBeenCalledExactlyOnceWith(mismatch);
      expect(onMessage.mock.calls.map(([op]) => op)).toEqual(phase === "after ready" ? ["kernel-ready"] : []);
      stream.cancel();
      expect(cancel).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  test("without an expected ID, legacy messages (including ones before readiness) pass through", async () => {
    const { stream, emit, onMessage } = fixture();
    emit(wire("cell-op", { cell_id: "a" }) + wire("kernel-ready", {}));
    expect(onMessage.mock.calls).toEqual([["cell-op", { cell_id: "a" }], ["kernel-ready", {}]]);
    stream.cancel();
    await stream.done;
  });

  test("legacy selection can learn a stable ID but a later kernel-ready may not switch it", async () => {
    const { stream, emit, onMessage } = fixture();
    emit(wire("kernel-ready", { stable_session_id: stable }));
    emit(wire("kernel-ready", { stable_session_id: "sess-other" }) + wire("cell-op", { cell_id: "wrong" }));
    expect(onMessage).toHaveBeenCalledExactlyOnceWith("kernel-ready", { stable_session_id: stable });
    await expect(stream.done).resolves.toEqual(mismatch);
  });

  test.each([[undefined, 15_000], [125, 125]])("keepalives cannot prolong the ready deadline (%s)", async (override, duration) => {
    vi.useFakeTimers();
    try {
      const { stream, emit, onMessage, cancel } = fixture(stable, ": initial ping\n\n", "pending", override);
      await vi.advanceTimersByTimeAsync(duration - 1);
      emit(": late ping\n\n" + wire("cell-op", { cell_id: "a" }));
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(stream.done).resolves.toEqual({ kind: "handshake-timeout", reason: "Notebook observation timed out waiting for kernel readiness." });
      emit(wire("kernel-ready", { stable_session_id: stable }));
      expect(onMessage).not.toHaveBeenCalled();
      stream.cancel();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  test("readiness (including synchronous legacy readiness), cancellation, and stream end clear the timer", async () => {
    vi.useFakeTimers();
    try {
      const legacy = fixture(undefined, wire("kernel-ready"));
      expect(vi.getTimerCount()).toBe(0);
      legacy.stream.cancel();
      await legacy.stream.done;
      const ready = fixture(stable);
      expect(vi.getTimerCount()).toBe(1);
      ready.emit(wire("kernel-ready", { stable_session_id: stable }));
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(ready.cancel).not.toHaveBeenCalled();
      ready.stream.cancel();
      await ready.stream.done;
      const cancelled = fixture(stable, undefined, "pending");
      cancelled.stream.cancel();
      expect(vi.getTimerCount()).toBe(0);
      const observed = vi.fn();
      void cancelled.stream.done.then(observed);
      await Promise.resolve();
      expect(observed).toHaveBeenCalledExactlyOnceWith({ kind: "ended" });
      cancelled.emit(wire("kernel-ready", { stable_session_id: stable }));
      expect(cancelled.onMessage).not.toHaveBeenCalled();
      const ended = fixture(stable);
      ended.end({ ok: true });
      await expect(ended.stream.done).resolves.toEqual({ kind: "ended" });
      expect(vi.getTimerCount()).toBe(0);
      expect(ended.cancel).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  test("pre-ready close events and HTTP errors retain their status", async () => {
    const close = fixture(stable, 'event: close\ndata: {"code":1000,"reason":"bye"}\n\n');
    await expect(close.stream.done).resolves.toEqual({ kind: "closed", code: 1000, reason: "bye" });
    expect(close.cancel).toHaveBeenCalledTimes(1);
    const http = fixture(stable);
    http.end({ ok: false, status: 403 });
    await expect(http.stream.done).resolves.toEqual({ kind: "http-error", code: 403 });
    expect(http.cancel).not.toHaveBeenCalled();
  });
});
