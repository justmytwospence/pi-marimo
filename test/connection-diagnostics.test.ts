import { expect, test } from "vitest";
import { captureConnectionDiagnostics, connectionDiagnostics } from "../src/core/connection-diagnostics.js";
import { NotebookState } from "../src/core/notebook.js";
import type { Followed } from "../src/core/watcher.js";

function fixture(): Followed {
  const notebook = new NotebookState();
  notebook.apply("kernel-ready", { cell_ids: ["a", "b"], codes: ["secret source", "other"], names: ["_", "_"], last_executed_code: { a: "old" } });
  const a = notebook.cells.get("a")!;
  a.stale = true; a.error = "private output";
  notebook.cells.get("b")!.blocked = "private reason";
  return { attachment: { url: "http://proxy-user:proxy-password@localhost:1234/proxy/path-credential?token=query-credential#fragment-credential", path: "/n.py", sessionId: "host-nb-1", notebookId: "nb-1", runtimeId: "rt-1" }, canonicalPath: "/n.py", notebook, connection: "disconnected", observationError: "lookup unavailable", current: true, touchedAt: 0 };
}

test("reports identities and attention without source, output or URL credentials", () => {
  const f = fixture();
  const observed = captureConnectionDiagnostics([f]);
  const out = connectionDiagnostics(observed, [
    { url: f.attachment.url, path: "/n.py", sessionId: "host-nb-1", notebookId: "nb-1", runtimeId: "rt-1" },
    { url: f.attachment.url, path: "/n.py", sessionId: "host-nb-2", notebookId: "nb-2", runtimeId: "rt-2" },
    { url: "http://localhost:1234/another-prefix", path: "/n.py", sessionId: "host-nb-3", notebookId: "nb-3", runtimeId: "rt-unrelated" },
  ]);
  expect(out).toContain("  Server: http://localhost:1234\n");
  expect(out).toContain("Notebook ID: nb-1; runtime: rt-1");
  expect(out).toContain("Listed runtimes: rt-1, rt-2");
  expect(out).not.toContain("rt-unrelated");
  expect(out).toContain("lookup unavailable");
  expect(out).toContain("edited-not-run, stale, error");
  expect(out).toContain("b: blocked");
  expect(out).toContain("Browser identity was not inspected");
  expect(out).toContain("not proof that a browser painted a chart");
  for (const secret of ["secret source", "private output", "private reason", "proxy-user", "proxy-password", "/proxy/", "path-credential", "query-credential", "fragment-credential"]) expect(out).not.toContain(secret);
  expect(connectionDiagnostics(observed, undefined)).toContain("Catalog: unavailable");
});

test("bounds notebooks, attention cells and Unicode code points with omission counts", () => {
  const f = fixture();
  for (let i = 0; i < 12; i++) {
    const cell = { ...f.notebook.cells.get("a")!, id: `cell${i}` };
    f.notebook.cells.set(cell.id, cell); f.notebook.order.push(cell.id);
  }
  const out = connectionDiagnostics(captureConnectionDiagnostics(Array(33).fill(f)), []);
  expect(out).toContain("6 attention cells omitted");
  expect(out).toMatch(/notebooks omitted|diagnostic lines omitted/u);
  expect(Array.from(out).length).toBeLessThanOrEqual(12000);
  const huge = connectionDiagnostics(captureConnectionDiagnostics([{ ...f, canonicalPath: "😀".repeat(13000) }]), []);
  expect(Array.from(huge).length).toBeLessThanOrEqual(12000);
  expect(huge).toContain("diagnostic lines omitted");
});
