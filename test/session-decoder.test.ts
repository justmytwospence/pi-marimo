// marimo 0.26 host events (execution, output, console) decoded into the cell-ops NotebookState applies.
import { describe, expect, test } from "vitest";
import { NotebookState } from "../src/core/notebook.js";
import { SessionDecoder, type SseEvent } from "../src/core/sse.js";

const ev = (event: string, data: unknown): SseEvent => ({ event, data: JSON.stringify(data) });
const exec = (id: string, cell: string, state: Record<string, unknown>) =>
  ev("execution", { execution: { id, cell_id: cell, run_id: "run-1", created_at: "2026-01-01T00:00:00Z", state } });

function setup(): { nb: NotebookState; feed: (...events: SseEvent[]) => void } {
  const nb = new NotebookState();
  const decoder = new SessionDecoder();
  const feed = (...events: SseEvent[]) => {
    for (const e of events) for (const m of decoder.decode(e)) nb.apply(m.op, m.data);
  };
  feed(
    ev("cell", { cell: { id: "a", code: "x = 1", name: "_", config: {} } }),
    ev("cell", { cell: { id: "b", code: "print(x)\nx", name: "_", config: {} } }),
    ev("document", { document: { order: ["a", "b"] } }),
    ev("marimo", { marimo: { op: "kernel-ready" } }),
  );
  return { nb, feed };
}

describe("SessionDecoder host executions", () => {
  test("statuses, output and console of a run reach the cell", () => {
    const { nb, feed } = setup();
    feed(exec("e1", "b", { status: "queued" }));
    expect(nb.cells.get("b")?.status).toBe("queued");
    feed(exec("e1", "b", { status: "running", started_at: "2026-01-01T00:00:01Z" }));
    expect(nb.cells.get("b")?.status).toBe("running");
    feed(
      ev("console", { console: { execution_id: "e1", seq: 0, content: { kind: "text", stream: "stdout", text: "hello\n" } } }),
      ev("output", { output: { execution_id: "e1", media: { mimetype: "text/html", data: "<pre>1</pre>" } }, time: "2026-01-01T00:00:02Z" }),
      exec("e1", "b", { status: "completed", started_at: "2026-01-01T00:00:01Z", completed_at: "2026-01-01T00:00:03Z", outcome: { kind: "succeeded" } }),
    );
    const cell = nb.cells.get("b")!;
    expect(cell.status).toBe("idle");
    expect(cell.lastRunMs).toBe(2000);
    expect(cell.output).toMatchObject({ codeBlocks: [{ source: "1" }] });
    expect(cell.error).toBeUndefined();
  });

  test("a failed execution sets the cell's error, and a skipped one marks it blocked", () => {
    const { nb, feed } = setup();
    feed(
      exec("e1", "a", { status: "running", started_at: "2026-01-01T00:00:01Z" }),
      exec("e1", "a", { status: "completed", completed_at: "2026-01-01T00:00:02Z", outcome: { kind: "failed", error: { kind: "exception", name: "ZeroDivisionError", message: "division by zero", related: [] } } }),
      // Output that arrives after the failure does not replace the error.
      ev("output", { output: { execution_id: "e1", media: null } }),
      exec("e2", "b", { status: "completed", completed_at: "2026-01-01T00:00:02Z", outcome: { kind: "skipped", reason: "upstream-failed", message: "An ancestor raised an exception", related: [] } }),
    );
    expect(nb.cells.get("a")?.error).toBe("ZeroDivisionError: division by zero");
    expect(nb.cells.get("b")?.blocked).toBe("An ancestor raised an exception");
  });

  test("a new execution clears the previous console; a superseded one's late events are dropped", () => {
    const { nb, feed } = setup();
    feed(
      exec("e1", "b", { status: "running" }),
      ev("console", { console: { execution_id: "e1", seq: 0, content: { kind: "text", stream: "stdout", text: "old\n" } } }),
      exec("e2", "b", { status: "queued" }),
      ev("output", { output: { execution_id: "e1", media: { mimetype: "text/plain", data: "stale" } } }),
      exec("e1", "b", { status: "completed", outcome: { kind: "succeeded" } }),
    );
    expect(nb.cells.get("b")?.status).toBe("queued");
    expect(nb.cells.get("b")?.output).toBeUndefined();
    expect(nb.cells.get("b")?.console ?? []).toEqual([]);
  });

  test("a server that still sends cell-op messages is not decoded twice", () => {
    const decoder = new SessionDecoder();
    expect(decoder.decode(ev("marimo", { marimo: { op: "cell-op", cell_id: "a", status: "running" } }))).toHaveLength(1);
    expect(decoder.decode(exec("e1", "a", { status: "running" }))).toEqual([]);
  });
});
