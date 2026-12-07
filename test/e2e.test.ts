// Opt-in against a real marimo server: PI_MARIMO_LIVE_TEST=1 and `marimo` on PATH.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { ExecutionWaveObserver } from "../src/core/execution-observer.js";
import { kernelHeaders, runScratch, type ScratchEvent } from "../src/core/kernel.js";
import { liveMarimoFixture, marimoEnabled } from "./live-marimo.js";

const NOTEBOOK = `import marimo

app = marimo.App()


@app.cell
def _():
    import marimo as mo
    import time
    return mo, time


@app.cell
def _(mo):
    mo.md("""
    # Loading
    """)
    return


@app.cell
def _(mo):
    mo.md("""
    ## Slow step
    """)
    return


@app.cell
def _(time):
    time.sleep(3)
    y = 1
    return (y,)


if __name__ == "__main__":
    app.run()
`;

async function until<T>(check: () => T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}

test.skipIf(!marimoEnabled())("follows the notebooks open under the cwd, the most recently used one current", async () => {
  const fixture = liveMarimoFixture();
  const { dir } = fixture;
  const runAll = (file: string) => fixture.runPair(file, "import marimo._code_mode as cm\nasync with cm.get_context() as ctx:\n    for c in ctx.cells:\n        ctx.run_cell(c.id)\n");
  const file = join(dir, "nb.py");
  const other = join(dir, "other.py");
  const hidden = join(dir, ".worktrees", "branch", "nb.py");
  writeFileSync(file, NOTEBOOK);
  writeFileSync(other, NOTEBOOK.replace("## Slow step", "## Other step"));
  mkdirSync(join(dir, ".worktrees", "branch"), { recursive: true });
  writeFileSync(hidden, NOTEBOOK);
  const url = await fixture.start(dir);
  await Promise.all([
    fixture.openBrowser(file, "browser1"),
    fixture.openBrowser(other, "browser2"),
    fixture.openBrowser(hidden, "browser3"),
  ]);

  let changes = 0;
  const watcher = fixture.watch(() => changes++);
  await Promise.all([fixture.follow(file), fixture.follow(other)]);
  // The checkout under a hidden directory is left out.
  expect([watcher.attachment!.path, ...watcher.others().map((o) => o.path)].sort()).toEqual([file, other]);
  expect(watcher.notebook.order).toHaveLength(4);

  const [running] = await Promise.all([
    until(() => {
      const r = watcher.notebook.running();
      return r?.section.length === 2 ? r : undefined;
    }),
    runAll(file),
  ]);
  expect(watcher.attachment?.path).toBe(file);
  expect(running.section).toEqual(["Loading", "Slow step"]);
  await until(() => watcher.notebook.defs.get(running.cell.id)?.includes("y") && !watcher.notebook.running());
  expect(changes).toBeGreaterThan(3);

  // Running the other notebook makes it current.
  await Promise.all([
    until(() => watcher.attachment?.path === other && watcher.notebook.running()?.section.join() === "Loading,Other step"),
    runAll(other),
  ]);
  await until(() => !watcher.notebook.running());

  // An edit typed in the browser reaches us (marimo does not echo it to the
  // browser's own id), and makes its notebook current again.
  expect(watcher.seesBrowserEdits).toBe(true);
  const host = await fixture.ready("host record", () => fixture.findHost(url));
  const notebookId = await fixture.notebookId(file);
  const edit = await fetch(`${host.url}/notebooks/${encodeURIComponent(notebookId)}/edits`, {
    method: "POST",
    signal: fixture.signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${host.token}`, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ changes: [{ kind: "replace_cell", base_etag: "*", cell: { id: running.cell.id, code: "time.sleep(3)\ny = 2" } }] }),
  });
  expect(edit.ok, await edit.clone().text()).toBe(true);
  const cell = await until(() => watcher.attachment?.path === file && watcher.notebook.cells.get(running.cell.id)?.editedBy === "frontend" && watcher.notebook.cells.get(running.cell.id));
  expect(watcher.notebook.edited(cell)).toBe(true);

  // This session's agent working in other.py keeps it current, even while the user runs nb.py.
  expect(watcher.touch([{ url: url.replace("127.0.0.1", "localhost"), file: "other.py" }])).toBe(true);
  expect(watcher.attachment?.path).toBe(other);
  await Promise.all([
    until(() => watcher.followed().find((f) => f.attachment.path === file)?.notebook.running()),
    runAll(file),
  ]);
  expect(watcher.attachment?.path).toBe(other);
  await until(() => !watcher.followed().some((f) => f.notebook.running()));
  // By notebook id too; a target matching nothing changes nothing.
  expect(watcher.touch([{ url, notebook: notebookId }])).toBe(true);
  expect(watcher.attachment?.path).toBe(file);
  expect(watcher.touch([{ url, file: "missing.py" }])).toBe(false);

  // Pinning follows exactly the pinned notebooks, the hidden one included.
  watcher.setMode({ kind: "pinned", paths: [other, hidden] });
  const paths = () => watcher.followed().map((f) => f.attachment.path).sort().join();
  await until(() => paths() === [hidden, other].sort().join() && watcher.followed().every((f) => f.connection === "connected"));
}, 120_000);

test.skipIf(!marimoEnabled())("a browser joins and leaves an already running Pi headless kernel", async () => {
  const fixture = liveMarimoFixture();
  const file = join(fixture.dir, "nb.py");
  writeFileSync(file, NOTEBOOK);
  const url = await fixture.start(file);
  const watcher = fixture.watch();
  await fixture.ready("waiting notebook", () => watcher.waiting().some((entry) => entry.canonicalPath === file));
  expect(await fixture.kernels()).toEqual([]);

  const { notebookId, runtimeId } = await fixture.attach(file);
  const { notebook } = await fixture.follow(file);
  const [imports, title, section, slow] = notebook.ordered();
  const kernels = await fixture.kernels();
  expect(kernels).toEqual([expect.objectContaining({ notebookId, path: file, runtimeId })]);
  // Run only the cells we need, by the notebook's host id, before opening any browser consumer.
  await fixture.runPair(file, `import marimo._code_mode as cm
async with cm.get_context() as ctx:
    ctx.run_cell(${JSON.stringify(imports!.id)})
    ctx.run_cell(${JSON.stringify(title!.id)})
ctx.globals["time"]._pi_marimo_probe = ["pi"]
`);
  await until(() => title!.output?.text?.includes("Loading"));

  const browserId = "browser-joins-pi";
  const browser = await fixture.openBrowser(file, browserId);
  expect(browser.messages.find(({ op }) => op === "kernel-ready")?.data).toMatchObject({ cell_ids: notebook.order, runtime_id: runtimeId });
  // A distinct consumer sees replayed output and the Python state that only Pi had set.
  await vi.waitFor(() => expect(browser.messages).toContainEqual(expect.objectContaining({
    op: "cell-op",
    data: expect.objectContaining({ cell_id: title!.id, output: expect.objectContaining({ channel: "output", data: expect.stringContaining("Loading") }) }),
  })), { timeout: 10_000 });
  const observer = new ExecutionWaveObserver({
    target: { url, path: file, sessionId: `host-${notebookId}`, notebookId, runtimeId }, io: fixture.io, findHost: fixture.findHost,
  });
  onTestFinished(() => observer.stop());
  observer.start();
  await until(() => observer.snapshot().connection === "connected");
  const editAndRun = async (code: string, output: string) => {
    const since = browser.messages.length;
    await fixture.runPair(file, `import marimo._code_mode as cm
async with cm.get_context() as ctx:
    _previous = ctx.cells[${JSON.stringify(title!.id)}].code
    ctx.edit_cell(${JSON.stringify(title!.id)}, code=${JSON.stringify(code)})
`);
    await vi.waitFor(() => expect(browser.messages.slice(since)).toContainEqual(expect.objectContaining({
      op: "notebook-document-transaction", data: expect.objectContaining({ transaction: expect.objectContaining({
        source: "code-mode", changes: expect.arrayContaining([{ type: "set-code", cellId: title!.id, code }]),
      }) }),
    })), { timeout: 10_000 });
    await fixture.runPair(file, `import marimo._code_mode as cm
async with cm.get_context() as ctx:
    ctx.run_cell(${JSON.stringify(title!.id)})
`);
    await vi.waitFor(() => expect(browser.messages.slice(since)).toContainEqual(expect.objectContaining({
      op: "cell-op", data: expect.objectContaining({ cell_id: title!.id,
        output: expect.objectContaining({ channel: "output", data: expect.stringContaining(output) }) }),
    })), { timeout: 10_000 });
  };
  await editAndRun('mo.md("Live one")', "Live one");
  observer.stop();
  await editAndRun('mo.md("Live two")', "Live two");
  expect(browser.messages.filter(({ op }) => op === "kernel-ready" || op === "reconnected").map(({ op }) => op)).toEqual(["kernel-ready"]);
  const browserTarget = { url, sessionId: browserId };
  const events: ScratchEvent[] = [];
  const shared = await runScratch({ url, notebookId }, 'assert time._pi_marimo_probe == ["pi"]\ntime._pi_marimo_probe.append("browser")',
    (event) => events.push(event), AbortSignal.any([fixture.signal, AbortSignal.timeout(10_000)]), undefined, fixture.findHost);
  expect(shared.success, JSON.stringify(events)).toBe(true);
  expect(await fixture.kernels()).toEqual(kernels);

  const headers = await kernelHeaders(browserTarget);
  const browserStatus = async () => {
    const res = await fetch(`${url}/api/kernel/status`, { headers, signal: AbortSignal.any([fixture.signal, AbortSignal.timeout(2000)]) }).catch(() => undefined);
    return res?.ok ? await res.json() : undefined;
  };
  expect(await browserStatus()).toEqual({ state: "idle" });
  expect(browser.connected).toBe(true);
  await browser.close();
  // The kernel is the notebook's, not the browser's: it keeps its state (checked next) once the browser is gone.
  await fixture.runPair(file, `import marimo._code_mode as cm
assert time._pi_marimo_probe == ["pi", "browser"]
assert "y" not in globals()
async with cm.get_context() as ctx:
    ctx.run_cell(${JSON.stringify(section!.id)})
`);
  await until(() => section!.output?.text?.includes("Slow step"));
  expect(slow!.output).toBeUndefined();
  expect(slow!.lastRunMs).toBeUndefined();
  expect(await fixture.kernels()).toEqual(kernels);
  expect(watcher.followed()).toEqual([expect.objectContaining({ connection: "connected", notebook,
    attachment: expect.objectContaining({ sessionId: `host-${notebookId}`, path: file, url }),
  })]);
  expect(notebook.cells.get(title!.id)).toBe(title); // No watcher reset or kernel replay on browser close.
}, 120_000);
