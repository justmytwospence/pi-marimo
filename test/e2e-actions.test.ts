// Opt-in against a real marimo: PI_MARIMO_LIVE_TEST=1 and `marimo` on PATH. What the view does to a
// notebook, end to end: Pi starts the server, opens the notebook without a browser, runs its cells,
// sets a widget, runs Python in the scratchpad, and marks a cell with marimo-lens 0.2.3.
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { CellOperations, CODE_MODE_HELP } from "../src/cells.js";
import { sourceHash } from "../src/core/cell-operation.js";
import { EditCellService, type ScratchExecute } from "../src/core/edit-cell.js";
import { ExecutionHost } from "../src/core/execution.js";
import { ExecutionWaveObserver } from "../src/core/execution-observer.js";
import { NotebookState } from "../src/core/notebook.js";
import type { ExecuteParams } from "../src/executions.js";
import { PackageClient } from "../src/core/packages.js";
import type { CellOutput } from "../src/core/output.js";
import { callFunction, fileText } from "../src/core/table-rpc.js";
import { kernelHeaders, runCells, setUiValues } from "../src/core/kernel.js";
import { markCell, unmarkSelection } from "../src/ui/lens-mark.js";
import { runScratch, type ScratchEvent } from "../src/core/kernel.js";
import { notebookKey } from "../src/ui/identity.js";
import { liveMarimoFixture, marimoEnabled } from "./live-marimo.js";
import { NotebookView } from "../src/ui/view.js";

const live = marimoEnabled();

/** Scratch runs against the fixture's own server, whose host record is in its private state directory. */
const scratchOn = (fixture: { findHost: Parameters<typeof runScratch>[5] }): ScratchExecute => (target, code, onEvent, signal) =>
  runScratch(target, code, onEvent, signal, undefined, fixture.findHost);

async function startNotebook(name: string, source: string) {
  const fixture = liveMarimoFixture();
  const file = join(fixture.dir, name);
  writeFileSync(file, source);
  const url = await fixture.start(file);
  const { notebookId, runtimeId } = await fixture.attach(file);
  const sessionId = `host-${notebookId}`;
  const watcher = fixture.watch();
  const followed = await fixture.follow(file);
  return { fixture, file, url, sessionId, notebookId, runtimeId, watcher, followed };
}

test.skipIf(!live)("package-list-read-only in a disposable fixture session", async () => {
  const { fixture, file, sessionId, watcher, followed } = await startNotebook("packages.py", NOTEBOOK);
  let client: PackageClient | undefined;
  try {
    client = new PackageClient({
      target: followed.attachment, filename: file, notebook: followed.notebook,
      isCurrent: () => watcher.followed().some(f => f.notebook === followed.notebook && f.attachment.sessionId === sessionId),
      isConnected: () => followed.connection === "connected", executeOnce: scratchOn(fixture), reconcile: () => undefined,
      timeoutMs: 30_000,
    });
    // Deliberately no install/upgrade/remove here, even on disposable notebooks:
    // the Python environment itself can be shared with the developer's server.
    const snapshot = await client.list();
    expect(snapshot.fingerprint.filename).toBe(file);
    expect(snapshot.fingerprint.pid).toBeGreaterThan(0);
    expect(snapshot.fingerprint.executable.startsWith("/")).toBe(true);
    // CI installs marimo into a pip-enabled Python, not an unseeded uv tool environment.
    expect(snapshot.packages).toContainEqual({ name: "marimo", version: snapshot.fingerprint.version });
  } finally {
    client?.dispose();
  }
}, 120_000);

const NOTEBOOK = `import marimo

app = marimo.App()


@app.cell
def _():
    import marimo as mo
    return (mo,)


@app.cell
def _(mo):
    n = mo.ui.slider(0, 10, value=3, label="n")
    n
    return (n,)


@app.cell
def _(n):
    doubled = n.value * 2
    print(f"doubled={doubled}")
    doubled
    return (doubled,)


if __name__ == "__main__":
    app.run()
`;

// marimo renders scalar results as <pre>; ordered HTML preserves these as code blocks,
// not prose in output.text. Require a single result block, not a substring elsewhere.
function scalarResult(output: CellOutput | undefined): string | undefined {
  if (output?.blocks?.length !== 1) return undefined;
  const leaf = output.blocks[0]!.output;
  return leaf.kind === "text" && leaf.text === "" && leaf.codeBlocks?.length === 1
    ? leaf.codeBlocks[0]!.source : undefined;
}

async function until<T>(check: () => T | undefined | false, ms = 30_000, diagnostic?: () => unknown): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out${diagnostic ? `: ${JSON.stringify(diagnostic())}` : ""}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

// Regression: the execution observer once connected as the notebook's own consumer;
// when it closed, marimo dropped that consumer and answered every later widget change 403.
test.skipIf(!live)("observing an execution leaves the notebook's own session writable", async () => {
  const { fixture, file, url, sessionId, notebookId, runtimeId, followed } = await startNotebook("nb.py", NOTEBOOK);
  const nb = followed.notebook;
  const target = followed.attachment;
  await runCells(target, nb.ordered().map((c) => ({ id: c.id })), undefined, fixture.findHost);
  const slider = await until(() => nb.ordered().map((c) => c.output?.widgets?.[0]).find((w) => w?.kind === "slider"));
  await setUiValues(target, [slider.objectId], [4]);
  for (let round = 0; round < 2; round++) {
    const states: string[] = [];
    const observer = new ExecutionWaveObserver({ target: { url, path: file, sessionId, notebookId, runtimeId }, io: fixture.io, findHost: fixture.findHost, onChange: (snapshot) => states.push(snapshot.connection) });
    onTestFinished(() => observer.stop());
    observer.start();
    try {
      await until(() => states.includes("connected"), 30_000, () => states);
    } finally { observer.stop(); }
    // Give marimo time to drop the closed stream's consumer.
    await new Promise((r) => setTimeout(r, 1500));
    await setUiValues(target, [slider.objectId], [5 + round]);
  }
  const doubled = await until(() => nb.ordered().find((c) => c.code.includes("doubled =") && scalarResult(c.output) === "12"), 30_000, () => nb.ordered());
  expect(doubled).toBeDefined();
}, 120_000);

test.skipIf(!live)("a notebook Pi starts: run, set a widget, run Python, mark a cell", async () => {
  const { fixture, sessionId, followed: f } = await startNotebook("nb.py", NOTEBOOK);
  expect(f.attachment.sessionId).toBe(sessionId);
  const nb = f.notebook;
  await runCells(f.attachment, nb.ordered().map((c) => ({ id: c.id })), undefined, fixture.findHost);
  const doubled = await until(() => nb.ordered().find((c) => c.code.includes("doubled =") && scalarResult(c.output) === "6"), 30_000, () => nb.ordered());
  // Terminal parsing is asynchronous: an output event need not have flushed stdout yet.
  await until(() => doubled.console?.some(line => line.stream === "stdout" && line.text === "doubled=6"), 30_000, () => doubled);
  const slider = await until(() => nb.ordered().map((c) => c.output?.widgets?.[0]).find((w) => w?.kind === "slider"));
  expect(slider).toMatchObject({ label: "n", initial: 3, start: 0, stop: 10 });
  await setUiValues(f.attachment, [slider.objectId], [7]);
  await until(() => scalarResult(doubled.output) === "14", 30_000, () => doubled);
  await until(() => doubled.console?.some(line => line.stream === "stdout" && line.text === "doubled=14"), 30_000, () => doubled);
  expect(doubled.console?.some(line => line.text === "doubled=6")).toBe(false);
  expect(doubled.lastRunMs).toBeGreaterThanOrEqual(0);

  const events: ScratchEvent[] = [];
  const result = await runScratch(f.attachment, "print(n.value + 1)", (e) => events.push(e), undefined, undefined, fixture.findHost);
  expect(events).toContainEqual({ stream: "stdout", text: "8" });
  expect(result.success).toBe(true);

  await until(() => nb.lens.present, 10_000, () => "marimo-lens 0.2.3 did not mount in the fixture kernel");
  const label = await markCell(f, doubled, "why 14?");
  const selection = nb.lens.selections().find((s) => s.label === label);
  expect(selection).toMatchObject({ note: "why 14?", cells: [doubled.id] });
  await unmarkSelection(f, selection!.id);
  await until(() => !nb.lens.selections().some((s) => s.id === selection!.id));
}, 120_000);

// Only this generated fixture is driven by the keyboard test, never a discovered user notebook.
const KEYBOARD_NOTEBOOK = `import marimo

app = marimo.App()


@app.cell
def _():
    import marimo as mo
    return (mo,)


@app.cell
def _(mo):
    n = mo.ui.slider(0, 10, value=3, label="n")
    n
    return (n,)


@app.cell
def _(mo):
    enabled = mo.ui.checkbox(value=False, label="enabled")
    enabled
    return (enabled,)


@app.cell
def _(n, enabled):
    keyboard_result = n.value * 2 + int(enabled.value)
    keyboard_result
    return (keyboard_result,)


@app.cell
def _(mo):
    cities = mo.ui.table(
        [{"city": "Oslo", "population": 11}, {"city": "Rome", "population": 22}],
        selection="multi", label="Cities",
    )
    cities
    return (cities,)


@app.cell
def _(cities):
    selection_count = len(cities.value)
    selection_count
    return (selection_count,)


if __name__ == "__main__":
    app.run()
`;

test.skipIf(!live)("keyboard controls update kernel values; table cursor, full value, copy and selection agree", async () => {
  const { fixture, sessionId, followed: f } = await startNotebook("keyboard.py", KEYBOARD_NOTEBOOK);
  let view: NotebookView | undefined;
  try {
    expect(f.attachment.sessionId).toBe(sessionId);
    const nb = f.notebook;
    await runCells(f.attachment, nb.ordered().map(c => ({ id: c.id })), undefined, fixture.findHost);
    const result = await until(() => nb.ordered().find(c => c.code.includes("keyboard_result =") && scalarResult(c.output) === "6"));
    const count = await until(() => nb.ordered().find(c => c.code.includes("selection_count =") && scalarResult(c.output) === "0"));
    const slider = await until(() => nb.ordered().find(c => c.code.includes("n = mo.ui.slider") && c.output?.widgets?.some(w => w.kind === "slider")));
    const checkbox = await until(() => nb.ordered().find(c => c.code.includes("enabled = mo.ui.checkbox") && c.output?.widgets?.some(w => w.kind === "checkbox")));
    const table = await until(() => nb.ordered().find(c => c.code.includes("cities = mo.ui.table") && c.output?.table?.objectId));
    const writes: string[] = [];
    const mutations: Promise<void>[] = [];
    const rpcCalls: Array<{ fn: string; args: unknown; result: Promise<unknown> }> = [];
    view = new NotebookView(
      { requestRender: () => {}, terminal: { rows: 32, write: (text: string) => writes.push(text) } } as ConstructorParameters<typeof NotebookView>[0],
      { fg: (_color: string, text: string) => text, bold: (text: string) => text },
      notebookKey(f),
      {
        followed: () => [f], interrupt: async () => {}, openInBrowser: () => {},
        setWidget: (followed, cell, widget, value) => {
          followed.notebook.setUserValue(cell.id, widget.objectId, widget.label, value);
          mutations.push(setUiValues(followed.attachment, [widget.objectId], [value]));
        },
        table: {
          call: (followed, id, fn, args) => {
            const result = callFunction(followed, id, fn, args);
            rpcCalls.push({ fn, args, result });
            return result;
          },
          file: fileText,
        },
        setTableSelection: (followed, cell, id, value) => {
          followed.notebook.setUserValue(cell.id, id, "table selection", value);
          mutations.push(setUiValues(followed.attachment, [id], [value]));
        },
      },
      () => {},
    );
    const screen = () => view!.render(120).join("\n");
    const press = (key: string) => { view!.handleInput(key); screen(); };
    // Move the notebook cursor using keys, rather than injecting a private view state.
    const goTo = (id: string) => {
      press("g");
      for (let i = 0; i < nb.order.indexOf(id); i++) press("j");
      expect(view!.snapshot().cursor).toBe(id);
    };
    screen();
    goTo(slider.id);
    press("\r"); // Enter on a control cell enters widget mode, not source editing.
    expect(view.snapshot().widget).toMatchObject({ cell: slider.id, index: 0 });
    press("l");
    await Promise.all(mutations);
    await until(() => scalarResult(result.output) === "8", 30_000, () => result);
    press("\r"); // Type a slider value through the real dock editor.
    press("\x7f");
    press("7");
    press("\r");
    await Promise.all(mutations);
    await until(() => scalarResult(result.output) === "14", 30_000, () => result);
    press("\t");
    expect(view.snapshot().widget).toMatchObject({ cell: checkbox.id, index: 0 });
    press(" ");
    await Promise.all(mutations);
    await until(() => scalarResult(result.output) === "15", 30_000, () => result);
    press("\x1b[Z");
    expect(view.snapshot().widget).toMatchObject({ cell: slider.id, index: 0 });
    press("\x1b");
    expect(view.snapshot().widget).toBeUndefined();

    goTo(table.id);
    press("t");
    expect(view.snapshot().table).toMatchObject({ cell: table.id, objectId: table.output!.table!.objectId });
    press("l"); // population column
    press("s"); // A real server-side sort, not fixture-supplied rows.
    await until(() => rpcCalls.some(call => call.fn === "search"));
    await Promise.all(rpcCalls.map(call => call.result));
    expect(rpcCalls).toEqual(expect.arrayContaining([
      expect.objectContaining({ fn: "search", args: expect.objectContaining({ sort: [{ by: "population", descending: false }] }) }),
    ]));
    expect(screen()).toContain("Rome");
    press("j"); // Rome, population 22
    expect(scalarResult(count.output)).toBe("0");
    expect(mutations).toHaveLength(3); // Cursor movement and sorting never select rows.
    const tableState = view.snapshot().table;
    press("v");
    expect(view.snapshot().message?.text).toBe("22");
    press("\x1b");
    expect(view.snapshot().message).toBeUndefined();
    expect(view.snapshot().table).toEqual(tableState);
    press("y");
    expect(writes.at(-1)).toBe(`\x1b]52;c;${Buffer.from("22").toString("base64")}\x07`);
    press(" ");
    await Promise.all(mutations);
    await until(() => scalarResult(count.output) === "1", 30_000, () => count);
    const events: ScratchEvent[] = [];
    const selected = await scratchOn(fixture)(f.attachment, 'print(cities.value == [{"city": "Rome", "population": 22}])', event => events.push(event), fixture.signal);
    expect(selected.success).toBe(true);
    expect(events).toContainEqual({ stream: "stdout", text: "True" });
    press(" ");
    await Promise.all(mutations);
    await until(() => scalarResult(count.output) === "0", 30_000, () => count);
    press("\x1b");
    expect(view.snapshot().table).toBeUndefined();
  } finally {
    view?.dispose();
  }
}, 120_000);

// Explicitly approved disposable-fixture exception: never edit an existing notebook.
const SAVE_NOTEBOOK = `import marimo

app = marimo.App()


@app.cell
def _():
    save_probe = 1
    save_probe
    return (save_probe,)


if __name__ == "__main__":
    app.run()
`;

test.skipIf(!live)("save API: save-only, canonical source, explicit run, and stale-source conflict", async () => {
  const { fixture, file, sessionId, watcher, followed } = await startNotebook("save-fixture.py", SAVE_NOTEBOOK);
  let editor: EditCellService | undefined;
  try {
    expect(followed.attachment.sessionId).toBe(sessionId);
    const nb = followed.notebook;
    const target = followed.attachment;
    const initialRun = await scratchOn(fixture)(target, `import marimo._code_mode as cm
async with cm.get_context() as ctx:
    for cell_id in ${JSON.stringify(nb.order)}:
        ctx.run_cell(cell_id)
`, () => {}, fixture.signal);
    expect(initialRun.success).toBe(true);
    const cell = await until(() => nb.ordered().find((c) => c.code.includes("save_probe =") && scalarResult(c.output) === "1" && c.status === "idle"), 30_000, () => nb.ordered());
    const original = cell.code;

    // Read the code-mode document, not just the service's local state.
    const inspect = async () => {
      const events: ScratchEvent[] = [];
      const result = await scratchOn(fixture)(target, `import json
import marimo._code_mode as cm
async with cm.get_context() as ctx:
    print("save-fixture:" + json.dumps({"code": ctx.cells[${JSON.stringify(cell.id)}].code}))
`, (event) => events.push(event), fixture.signal);
      if (!result.success) throw new Error(events.filter((event) => event.stream === "stderr").map((event) => event.text).reverse().join("\n") || JSON.stringify(result));
      const line = events.find((event) => event.stream === "stdout" && event.text.startsWith("save-fixture:"));
      expect(line).toBeDefined();
      return JSON.parse(line!.text.slice("save-fixture:".length)) as { code: string };
    };
    editor = new EditCellService({
      target,
      execute: scratchOn(fixture),
      notebook: nb,
      isCurrent: () => watcher.followed().some((f) => f.notebook === nb && f.attachment.path === file && f.attachment.sessionId === sessionId && f.connection === "connected"),
      reconcile: async () => {
        const canonical = await inspect();
        const current = nb.cells.get(cell.id);
        if (current) current.code = canonical.code;
      },
      timeoutMs: 30_000,
    });

    expect((await inspect()).code).toBe(original);
    const receipt = await editor.saveCell(cell.id, "save_probe = 2\nsave_probe\n", original);
    expect(receipt.requestId).toEqual(expect.any(String));
    expect(receipt.canonicalCode.trim()).toBe("save_probe = 2\nsave_probe");
    expect(cell.code).toBe(receipt.canonicalCode);
    expect((await inspect()).code).toBe(receipt.canonicalCode);
    expect(scalarResult(cell.output)).toBe("1");

    await editor.runSavedCell(cell.id, receipt.canonicalCode);
    await until(() => scalarResult(cell.output) === "2" && cell.status === "idle", 30_000, () => cell);
    expect((await inspect()).code).toBe(receipt.canonicalCode);

    await expect(editor.saveCell(cell.id, "save_probe = 999\nsave_probe", original)).rejects.toThrow(/changed elsewhere/i);
    expect((await inspect()).code).toBe(receipt.canonicalCode);
    expect(cell.code).toBe(receipt.canonicalCode);
    expect(scalarResult(cell.output)).toBe("2");
  } finally {
    editor?.dispose();
  }
}, 120_000);

test.skipIf(!live)("guarded cell batch uses the CLI, leaves a save-only cell, and rejects stale observed source", async () => {
  const { fixture, followed } = await startNotebook("guarded-fixture.py", SAVE_NOTEBOOK);
  const nb = followed.notebook;
  const original = nb.ordered()[0]!;
  const originalCode = original.code;
  // The CLI finds the host record in the fixture's private state directory, like its server.
  const host = new ExecutionHost({
    spawn: (bin, args, options) => spawn(bin, args, { ...options, env: fixture.env }),
    killGroup: (pid, signal) => { process.kill(-pid, signal); },
    observerFactory: options => new ExecutionWaveObserver({ ...options, io: fixture.io, findHost: fixture.findHost }),
  });
  onTestFinished(() => host.dispose());
  const operations = new CellOperations({ select: () => selected, followed: () => [selected], engage: () => {} });
  let selected = followed;
  let parent = "apply";
  const command = process.env.PI_MARIMO_LIVE_MARIMO?.split(" ").filter(Boolean) ?? ["marimo"];
  const codes: string[] = [];
  const ctx: Parameters<CellOperations["execute"]>[2] = {
    async executeTool(name, args, options) {
      expect(name).toBe("marimo_execute");
      const p = args as ExecuteParams;
      const id = `fixture-execution-${codes.length + 1}`;
      const toolCall = { type: "toolCall" as const, id: `${parent}/${codes.length + 1}`, name, arguments: p };
      const guard = operations.guardNativeCall(toolCall.id, p, options?.signal);
      codes.push(p.code);
      const target = { ...followed.attachment, canonicalPath: followed.canonicalPath ?? followed.attachment.path };
      const owner = { sessionId: "e2e-session", anchorId: id };
      host.start({ id, owner, target, label: p.label!, command, cwd: fixture.dir, code: p.code, subscribed: false, isCurrent: () => guard?.(target) === true });
      const details = await host.waitForResult(id, 20_000, options?.signal) ?? host.get(owner, id);
      return { toolCall, result: { details, content: [{ type: "text", text: [details.stdout, details.stderr, ...details.errors].join("\n") }] }, isError: false, durationMs: 1 };
    },
  };
  // Attribution intentionally ignores document transactions during the 1.5 s
  // replay window after kernel-ready. Exercise the normal live path.
  await new Promise(resolve => setTimeout(resolve, 1600));
  const fresh = "save_probe = 2\nsave_probe";
  const unused = 'raise RuntimeError("unselected cell ran")';
  const result = await operations.execute(parent, {
    action: "apply", changes: [
      { kind: "edit", cell: original.id, expectedHash: sourceHash(originalCode), code: fresh },
      { kind: "create", key: "saved_only", code: unused, after: original.id },
    ], run: [original.id],
  }, ctx, fixture.signal);
  expect(result.content[0]?.text, JSON.stringify(result.details)).toContain("Confirmed source effects");
  expect(result.details.state, result.content[0]?.text).toBe("succeeded");
  expect(result.details.sourceEffects).toEqual([
    { kind: "edit", id: original.id, hash: sourceHash(fresh) },
    { kind: "create", key: "saved_only", id: expect.any(String), hash: sourceHash(unused) },
  ]);
  expect(codes).toHaveLength(2);
  expect(codes[0]).toBe(CODE_MODE_HELP);
  const created = await until(() => nb.ordered().find(cell => cell.code === unused));
  await until(() => scalarResult(original.output) === "2" && original.status === "idle");
  expect(nb.order.indexOf(created.id)).toBe(nb.order.indexOf(original.id) + 1);
  expect(created.hideCode).toBe(false);
  expect(created.output).toBeUndefined();
  expect(nb.agentChanges.get(original.id)?.kind).toBe("edited");
  expect(nb.agentChanges.get(created.id)?.kind).toBe("created");

  // Retain the correct IDs/order but simulate a follower that missed one source change.
  // The stale state passes local hash validation, reaching the actual live precondition.
  const stale = new NotebookState();
  const current = nb.ordered().map(({ id, code, name }) => ({ id, code, name }));
  stale.apply("kernel-ready", { cell_ids: nb.order, codes: current.map(c => c.id === original.id ? originalCode : c.code), names: current.map(c => c.name) });
  selected = { ...followed, notebook: stale };
  parent = "stale-apply";
  const conflict = await operations.execute(parent, {
    action: "apply", changes: [
      { kind: "create", key: "must_not_create", code: "unwanted = 1", before: original.id },
      { kind: "edit", cell: original.id, expectedHash: sourceHash(originalCode), code: "save_probe = 999" },
    ],
  }, ctx, fixture.signal);
  expect(conflict.content[0]?.text, JSON.stringify(conflict.details)).toContain("Confirmed source conflict; no notebook changes applied.");
  expect(conflict.content[0]?.text).not.toContain("not submitted");
  expect(conflict.details.sourceEffects).toBeUndefined();
  expect(codes).toHaveLength(4);
  expect(nb.ordered().map(cell => cell.code)).toEqual(current.map(cell => cell.code));
  expect(original.code).toBe(fresh);
  expect(scalarResult(original.output)).toBe("2");
}, 120_000);

// Disposable lazy notebook. Leave durable evidence if the unrelated cell ever starts.
const browserSaveNotebook = (sentinel: string) => `import marimo

app = marimo.App()


@app.cell
def _():
    shared_state = []
    len(shared_state)
    return (shared_state,)


@app.cell
def _():
    view_probe = -1
    view_probe
    return (view_probe,)


@app.cell
def _():
    from pathlib import Path as _Path

    _Path(${JSON.stringify(sentinel)}).touch()
    raise RuntimeError("unrelated expensive cell must not run")
    return


if __name__ == "__main__":
    app.run()
`;

test.skipIf(!live)("Pi saves and explicitly runs in the browser-owned lazy kernel without reconnecting the browser", async () => {
  const fixture = liveMarimoFixture();
  const file = join(fixture.dir, "browser-save.py");
  const sentinel = join(fixture.dir, "expensive-ran");
  writeFileSync(file, browserSaveNotebook(sentinel));
  writeFileSync(join(fixture.dir, "pyproject.toml"), '[tool.marimo.runtime]\nauto_instantiate = false\non_cell_change = "lazy"\n');
  const url = await fixture.start(file);
  const browser = await fixture.openBrowser(file, "browser-owner");
  const kernels = await fixture.kernels();
  expect(kernels).toEqual([expect.objectContaining({ path: file, runtimeId: expect.any(String) })]);
  const { notebookId, runtimeId } = kernels[0] as { notebookId: string; runtimeId: string };
  const sessionId = `host-${notebookId}`;
  expect(browser.messages.find(({ op }) => op === "kernel-ready")?.data).toMatchObject({ runtime_id: runtimeId });

  // Refuse the host record temporarily: the observer must wait, not guess.
  let refuseLookup = true;
  const streams: string[] = [];
  const observerIo = {
    ...fixture.io,
    stream: (...args: Parameters<typeof fixture.io.stream>) => {
      streams.push(args[0]);
      return fixture.io.stream(...args);
    },
  };
  const observer = new ExecutionWaveObserver({
    target: { url, path: file, sessionId, notebookId, runtimeId }, io: observerIo, retryMs: 100,
    findHost: async (hostUrl) => refuseLookup ? undefined : fixture.findHost(hostUrl),
  });
  onTestFinished(() => observer.stop());
  observer.start();
  await until(() => observer.snapshot().connection === "reconnecting");
  expect(streams).toEqual([]);
  refuseLookup = false;
  await until(() => observer.snapshot().connection === "connected");
  expect(streams.length).toBeGreaterThan(0);
  for (const stream of streams) expect(stream).toContain(`/notebooks/${notebookId}/events`);

  const watcher = fixture.watch();
  const { attachment: target, notebook } = await fixture.follow(file);
  const [seed, view, expensive] = notebook.ordered();
  await runCells({ url, notebookId }, [{ id: seed!.id }], undefined, fixture.findHost);
  await until(() => scalarResult(seed!.output) === "0" && seed!.status === "idle");
  // This value exists only in the browser's running kernel, not in the notebook source.
  expect(await scratchOn(fixture)(target, "shared_state.append(41)", () => {},
    AbortSignal.any([fixture.signal, AbortSignal.timeout(10_000)]))).toMatchObject({ success: true });

  const code = "view_probe = shared_state.pop() + 1\nview_probe";
  const editor = new EditCellService({
    target, notebook, timeoutMs: 30_000, execute: scratchOn(fixture),
    isCurrent: () => watcher.followed().some((f) => f.notebook === notebook && f.attachment.path === file && f.attachment.sessionId === sessionId && f.connection === "connected"),
    // A receipt may race the watcher. Only accept the actual stream event, never patch the local cell.
    reconcile: () => vi.waitFor(() => expect(view!.code).toBe(code), { timeout: 5000 }),
  });
  onTestFinished(() => editor.dispose());
  const sinceSave = browser.messages.length;
  const receipt = await editor.saveCell(view!.id, code, view!.code);
  expect(receipt.canonicalCode).toBe(code);
  await vi.waitFor(() => expect(browser.messages.slice(sinceSave)).toContainEqual(expect.objectContaining({
    op: "notebook-document-transaction",
    data: expect.objectContaining({ transaction: expect.objectContaining({
      source: "code-mode", changes: expect.arrayContaining([{ type: "set-code", cellId: view!.id, code }]),
    }) }),
  })), { timeout: 10_000 });
  expect(view!.output).toBeUndefined();
  expect(view!.lastRunMs).toBeUndefined();

  const sinceRun = browser.messages.length;
  await editor.runSavedCell(view!.id, receipt.canonicalCode);
  await vi.waitFor(() => expect(browser.messages.slice(sinceRun)).toContainEqual(expect.objectContaining({
    op: "cell-op",
    data: expect.objectContaining({ cell_id: view!.id, output: expect.objectContaining({ channel: "output", data: expect.stringContaining(">42</pre>") }) }),
  })), { timeout: 10_000 });
  await until(() => scalarResult(view!.output) === "42" && view!.status === "idle");
  // Cycle both Pi observers without reconnecting the original browser socket.
  observer.stop();
  observer.start();
  await until(() => observer.snapshot().connection === "connected");
  await watcher.stop();
  watcher.start();
  await fixture.follow(file);
  observer.stop();
  const nextCode = "view_probe = 43\nview_probe";
  const sinceRestart = browser.messages.length;
  await fixture.runPair(file, `import marimo._code_mode as cm
async with cm.get_context() as ctx:
    _previous = ctx.cells[${JSON.stringify(view!.id)}].code
    ctx.edit_cell(${JSON.stringify(view!.id)}, code=${JSON.stringify(nextCode)})
`);
  await vi.waitFor(() => expect(browser.messages.slice(sinceRestart)).toContainEqual(expect.objectContaining({
    op: "notebook-document-transaction",
    data: expect.objectContaining({ transaction: expect.objectContaining({
      source: "code-mode", changes: expect.arrayContaining([{ type: "set-code", cellId: view!.id, code: nextCode }]),
    }) }),
  })), { timeout: 10_000 });
  await fixture.runPair(file, `import marimo._code_mode as cm
async with cm.get_context() as ctx:
    ctx.run_cell(${JSON.stringify(view!.id)})
`);
  await vi.waitFor(() => expect(browser.messages.slice(sinceRestart)).toContainEqual(expect.objectContaining({
    op: "cell-op", data: expect.objectContaining({ cell_id: view!.id,
      output: expect.objectContaining({ channel: "output", data: expect.stringContaining(">43</pre>") }) }),
  })), { timeout: 10_000 });
  const status = await fetch(`${url}/api/kernel/status`, { headers: await kernelHeaders({ url, sessionId: "browser-owner" }), signal: fixture.signal });
  expect(await status.json()).toEqual({ state: "idle" });
  expect(expensive!.lastRunMs).toBeUndefined();
  expect(existsSync(sentinel)).toBe(false);
  expect(browser.connected).toBe(true);
  expect(browser.messages.filter(({ op }) => op === "kernel-ready" || op === "reconnected").map(({ op }) => op)).toEqual(["kernel-ready"]);
  expect(await fixture.kernels()).toEqual(kernels);
}, 120_000);
