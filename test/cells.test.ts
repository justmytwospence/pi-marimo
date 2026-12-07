import { spawnSync } from "node:child_process";
import { runToolCall, type ToolCallHooks } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, test, vi } from "vitest";
import { CellOperations, CODE_MODE_HELP, registerCellOperations } from "../src/cells.ts";
import { buildCellOperationCode, parseCellOperationReceipt, planCellOperation, sourceHash } from "../src/core/cell-operation.ts";
import type { ExecutionTarget } from "../src/core/execution.ts";
import { NotebookState } from "../src/core/notebook.ts";
import type { Followed } from "../src/core/watcher.ts";
import type { ExecuteParams } from "../src/executions.ts";

const old = "seed = 1";
const appliedCode = "seed = 2";
const notebookPath = "/work/fixture.py";
const data = [
  { id: "heading", name: "_", code: 'mo.md("## Data")' },
  { id: "seedId", name: "data", code: old },
  { id: "outputId", name: "_", code: "response = seed + offset" },
];
const edit = { kind: "edit" as const, cell: "data", expectedHash: sourceHash(old), code: appliedCode };
const create = { kind: "create" as const, key: "added", code: "independent = 2", after: "seedId" };
const effects = [{ kind: "edit", id: "seedId", hash: sourceHash(appliedCode) }, { kind: "create", id: "newId", key: "added", hash: sourceHash(create.code) }];
const applied = { action: "apply" as const, changes: [edit, create], run: ["seedId"] };
const receiptLine = (id: string, receipt: unknown) => `pi-marimo-cell-operation-${id}:${JSON.stringify(receipt)}`;
const body = (r: { content: Array<{ text: string }> }) => r.content.map(b => b.text).join("\n");

function fixture() {
  const notebook = new NotebookState();
  notebook.apply("kernel-ready", { cell_ids: data.map(d => d.id), names: data.map(d => d.name), codes: data.map(d => d.code) });
  notebook.apply("variables", { variables: [{ name: "seed", declared_by: ["seedId"], used_by: ["outputId"] }, { name: "offset", used_by: ["outputId"] }] });
  notebook.cells.get("outputId")!.stale = true;
  const followed: Followed = { attachment: { url: "http://localhost:2718", path: notebookPath, sessionId: "consumer", notebookId: "nb-1", runtimeId: "kernel1" }, notebook, connection: "connected", current: true, touchedAt: 0 };
  const engage = vi.fn();
  const select = vi.fn(() => followed);
  const operations = new CellOperations({ select, followed: () => [followed], engage });
  const calls: ExecuteParams[] = [];
  const launched: ExecuteParams[] = [];
  const ids: string[] = [];
  const options: {
    before?: ToolCallHooks["beforeToolCall"];
    onLaunch?: (p: ExecuteParams, guard: (target: ExecutionTarget) => boolean) => Record<string, unknown> | void;
  } = {};
  let parent = "parent";
  const native = {
    name: "marimo_execute", label: "Execute Python", description: "Fake notebook kernel",
    parameters: Type.Object({ code: Type.String(), label: Type.Optional(Type.String()), notebook: Type.Optional(Type.String()), url: Type.Optional(Type.String()), yield_ms: Type.Optional(Type.Number()), subscribe: Type.Optional(Type.Boolean()) }),
    async execute(id: string, params: ExecuteParams, signal?: AbortSignal) {
      // Real Pi's runToolCall performs schema validation and awaited hooks before reaching this entry.
      const guard = operations.guardNativeCall(id, params, signal)!;
      const target = { ...followed.attachment, canonicalPath: followed.canonicalPath ?? followed.attachment.path };
      if (!guard(target)) throw new Error("Captured target changed");
      launched.push(params);
      const mutation = params.code !== CODE_MODE_HELP;
      const nonce = /pi-marimo-cell-operation-([a-f\d-]+):/u.exec(params.code)?.[1];
      const detail = options.onLaunch?.(params, guard) ?? {};
      const stdout = mutation ? receiptLine(nonce!, { phase: "source", effects }) + "\n" : "Help on package marimo._code_mode in marimo:\n    get_context(\n";
      const details = { id: `execution-${launched.length}`, kind: "execute", state: "succeeded", target, stdout, ...detail };
      return { details, content: [{ type: "text" as const, text: `${details.stdout}${String(detail.stderr ?? "")}` }] };
    },
  };
  const executeTool = vi.fn<Parameters<CellOperations["execute"]>[2]["executeTool"]>(async (name, raw, opts) => {
    const args = raw as ExecuteParams;
    calls.push({ ...args });
    const id = `${parent}/${calls.length}`;
    ids.push(id);
    return runToolCall({ type: "toolCall", id, name, arguments: args }, {
      tools: [native], context: { messages: [] }, assistantMessage: {} as Parameters<typeof runToolCall>[1]["assistantMessage"],
      beforeToolCall: options.before, signal: opts?.signal,
    });
  });
  return {
    operations, select, engage, notebook, followed, options, calls, launched, ids, executeTool,
    run(params: Parameters<CellOperations["execute"]>[1] = applied, signal?: AbortSignal) {
      parent = `parent-${ids.length}`;
      return operations.execute(parent, params, { executeTool }, signal);
    },
  };
}

test("registers a portable object schema; inspect reads the observed document without a nested call", async () => {
  const f = fixture();
  const registerTool = vi.fn();
  registerCellOperations({ registerTool } as Pick<ExtensionAPI, "registerTool">, f.operations);
  expect(registerTool.mock.calls[0]?.[0]).toMatchObject({ name: "marimo_cells", parameters: { type: "object" }, description: expect.stringContaining("between the checked snapshot and marimo's commit") });
  const outline = await f.run({ action: "inspect" });
  expect(body(outline)).toContain("Last observed notebook document; no fresh Python evaluation");
  expect(body(outline)).toContain("## Data");
  expect(body(outline)).toContain("Kernel:");
  const observed = await f.run({ action: "inspect", cells: ["data", "outputId"] });
  expect(observed.details.cells).toEqual([
    expect.objectContaining({ id: "seedId", hash: sourceHash(old), definitions: ["seed"], references: [], section: ["Data"], directlyAffectedDescendants: ["outputId"] }),
    expect.objectContaining({ id: "outputId", stale: true, references: ["offset", "seed"] }),
  ]);
  expect(body(observed)).not.toContain('"code"');
  expect((await f.run({ action: "inspect", cells: ["data"], includeCode: true })).details.cells).toEqual([expect.objectContaining({ code: old })]);
  expect(f.engage).toHaveBeenCalledTimes(3);
  expect(f.executeTool).not.toHaveBeenCalled();
});

test("ambiguous selectors, overlarge Unicode source and invalid operation references fail before help", async () => {
  const f = fixture();
  f.select.mockImplementationOnce(() => { throw new Error("Ambiguous notebook"); });
  await expect(f.run({ action: "inspect" })).rejects.toThrow("Ambiguous notebook");
  await expect(f.run({ action: "inspect", cells: ["_"] })).rejects.toThrow("Ambiguous cell");
  f.notebook.cells.get("outputId")!.code = "🧪".repeat(64_001);
  await expect(f.run({ action: "inspect", cells: ["outputId"], includeCode: true })).rejects.toThrow("narrow the scope");
  const inputs: Array<[Parameters<CellOperations["execute"]>[1], string]> = [
    [{ action: "apply", changes: [{ ...create, code: "🧪".repeat(64_001) }] }, "narrow the scope"],
    [{ action: "apply", changes: [edit, { ...edit, cell: "seedId" }] }, "Duplicate edit"],
    [{ action: "apply", changes: [{ ...edit, expectedHash: sourceHash("stale") }] }, "hash mismatch"],
    [{ action: "apply", changes: [{ ...create, after: "missing" }] }, "No observed cell"],
    [{ action: "apply", changes: [{ ...create, after: "later" }, { ...create, key: "later" }] }, "earlier create"],
    [{ action: "apply", changes: [{ ...create, before: "seedId" }] }, "only one"],
    [{ action: "apply", changes: [create, create] }, "duplicate"],
    [{ action: "apply", changes: [edit], run: ["data"] }, "edited cell ID or create key"],
    [{ action: "apply", changes: [edit], run: ["outputId"] }, "edited cell ID or create key"],
    [{ action: "apply", changes: [edit], yield_ms: 120_001 }, "yield_ms"],
  ];
  for (const [input, message] of inputs) expect(body(await f.run(input))).toContain(message);
  expect(f.executeTool).not.toHaveBeenCalled();
  expect(planCellOperation(data, [{ ...create, code: "🧪".repeat(64_000) }]).changes).toHaveLength(1);
});

test("dedicated help ignores a shadowed notebook-global help", () => {
  const script = `import sys, types\nmarimo = types.ModuleType('marimo')\nmarimo.__path__ = []\ncm = types.ModuleType('marimo._code_mode')\ncm.get_context = lambda: None\nsys.modules['marimo'] = marimo\nsys.modules['marimo._code_mode'] = cm\ndef help(*args):\n    raise RuntimeError('notebook-global help called')\n${CODE_MODE_HELP}\n`;
  const result = spawnSync("python3", ["-c", script], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Help on module marimo._code_mode");
});

test("help is separate, verified and cached only for the captured kernel; mutation is one native call", async () => {
  const f = fixture();
  const result = await f.run();
  expect(f.calls).toHaveLength(2);
  expect(f.calls[0]).toMatchObject({ code: CODE_MODE_HELP, notebook: notebookPath, url: f.followed.attachment.url });
  expect(f.calls[1]).toMatchObject({ code: expect.stringContaining("_pi_source.edit_cell"), notebook: notebookPath, url: f.followed.attachment.url });
  expect(f.calls[1]).not.toHaveProperty("yield_ms");
  expect(body(result)).not.toContain("Help on package");
  expect(body(result)).toContain("Confirmed source effects");
  expect(body(result)).toContain("between the checked snapshot and marimo's commit");
  expect(body(result)).toContain("Explicit run targets: seedId");
  expect(body(result)).not.toContain("pi-marimo-cell-operation");
  expect(result.details.observedRunStatus).toMatchObject({ selected: [{ id: "seedId" }], descendants: [{ id: "outputId", stale: true }] });
  expect(result.details.sourceEffects).toEqual(effects);
  expect((await f.run({ ...applied, run: [], yield_ms: 0 })).details.sourceEffects).toEqual(effects);
  expect(f.calls[2]?.yield_ms).toBe(0);
  expect(f.calls).toHaveLength(3);
  f.followed.attachment.runtimeId = "kernel2";
  await f.run();
  expect(f.calls[3]?.code).toBe(CODE_MODE_HELP);
  f.operations.clearKernelInspections();
  await f.run();
  expect(f.calls[5]?.code).toBe(CODE_MODE_HELP);
});

test("Pi hook blocks both the dedicated help and mutation; failed help does not authorize apply", async () => {
  const f = fixture();
  f.options.before = () => Promise.resolve({ block: true, reason: "Permission blocked" });
  expect(body(await f.run())).toMatch(/not submitted[\s\S]*Permission blocked/u);
  expect(f.calls).toHaveLength(1);
  expect(f.launched).toHaveLength(0);
  f.options.before = undefined;
  f.options.onLaunch = () => ({ state: "failed", stderr: "ImportError: code mode unavailable" });
  expect(body(await f.run())).toMatch(/not submitted[\s\S]*ImportError/u);
  f.options.onLaunch = () => ({ stdout: "no help here" });
  expect(body(await f.run())).toMatch(/not submitted[\s\S]*No verified help/u);
  f.options.onLaunch = undefined;
  f.options.before = async ({ args }) => (args as ExecuteParams).code !== CODE_MODE_HELP ? { block: true, reason: "Apply blocked" } : undefined;
  expect(body(await f.run())).toMatch(/not submitted[\s\S]*Apply blocked/u);
  expect(f.calls.map(call => call.code === CODE_MODE_HELP)).toEqual([true, true, true, true, false]);
  expect(f.launched.every(call => call.code === CODE_MODE_HELP)).toBe(true);
});

test("guard checks rewritten args and target after Pi hooks, not post hoc toolCall.arguments", async () => {
  const f = fixture();
  f.options.before = async ({ args }) => { if ((args as ExecuteParams).code !== CODE_MODE_HELP) (args as ExecuteParams).code = "print('rewritten')"; };
  expect(body(await f.run())).toContain("arguments changed");
  expect(f.launched.map(call => call.code)).toEqual([CODE_MODE_HELP]);
  f.options.before = async () => { f.followed.attachment.sessionId = "different-consumer"; };
  expect(body(await f.run())).toContain("selected notebook kernel changed");
  expect(f.launched.map(call => call.code)).toEqual([CODE_MODE_HELP]);
  f.options.before = undefined;
  f.options.onLaunch = (_p, guard) => {
    const wrong = { ...f.followed.attachment, canonicalPath: notebookPath, runtimeId: "redirected" };
    expect(guard(wrong)).toBe(false);
  };
  expect(body(await f.run())).toContain("Confirmed source effects");
});

test("pre-dispatch cancellation sends nothing; abort after help sends no mutation", async () => {
  const f = fixture();
  expect(body(await f.run(applied, AbortSignal.abort()))).toContain("not submitted");
  expect(f.calls).toHaveLength(0);
  const timer = new AbortController();
  f.options.onLaunch = () => { timer.abort(); };
  expect(body(await f.run(applied, timer.signal))).toContain("not submitted");
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]?.code).toBe(CODE_MODE_HELP);
});

test("yield and after-submit abort return owned IDs and never invent a receipt or retry", async () => {
  const f = fixture();
  const controller = new AbortController();
  f.options.onLaunch = p => {
    if (p.code === CODE_MODE_HELP) return;
    controller.abort();
    return { state: "running", stdout: "scientific preview 0.012\n" };
  };
  const yielded = await f.run({ ...applied, yield_ms: 0 }, controller.signal);
  expect(yielded.details.id).toBe("execution-2");
  expect(body(yielded)).toMatch(/Source effects unconfirmed[\s\S]*execution-2 · running[\s\S]*0\.012/u);
  expect(f.calls).toHaveLength(2);
  f.options.onLaunch = () => ({ state: "unknown", stdout: "", stderr: "server disconnected" });
  const unknown = await f.run();
  expect(body(unknown)).toMatch(/unconfirmed[\s\S]*unknown[\s\S]*Do not retry[\s\S]*server disconnected/u);
  expect(f.calls).toHaveLength(3);
});

test("acknowledged source remains confirmed after a run fails and errors are not hidden", async () => {
  const f = fixture();
  f.options.onLaunch = p => p.code === CODE_MODE_HELP ? undefined : { state: "failed", stderr: "Traceback: unexpected computation error", errors: ["unexpected computation error"] };
  const result = await f.run();
  expect(result.isError).toBe(true);
  expect(result.details.sourceEffects).toEqual(effects);
  expect(body(result)).toMatch(/Confirmed source effects[\s\S]*execution-2 · failed[\s\S]*Traceback/u);
  expect(result.details.retainedText).toContain("Traceback");
});

test("strict receipt checks reject incomplete, contradictory or foreign acknowledgements", () => {
  const plan = planCellOperation(data, [edit, create], ["seedId"]);
  const source = receiptLine("request", { phase: "source", effects });
  const conflict = receiptLine("request", { phase: "source-conflict", reason: "source conflict; no notebook changes applied" });
  expect(parseCellOperationReceipt(source + "\n" + source, plan, "request")).toEqual({ source: "confirmed", effects });
  expect(parseCellOperationReceipt(conflict, plan, "request")).toEqual({ source: "conflict" });
  for (const wrong of [
    source.slice(0, -2), source.replace("request:", "wrong:"), source + "\n" + conflict, `not at line start ${source}`,
    receiptLine("request", { phase: "source", effects: [effects[0], { ...effects[1], id: "seedId" }] }),
    receiptLine("request", { phase: "source", effects: [effects[0], { ...effects[1], key: "unexpected" }] }),
    receiptLine("request", { phase: "source", effects: [effects[0], { ...effects[1], hash: "not a SHA-256 hash" }] }),
  ]) expect(parseCellOperationReceipt(wrong, plan, "request")).toEqual({ source: "unconfirmed" });
});

// Exercise the generated Python against a synchronous queue and snapshotting
// fake cm API. This test is optional on Node-only machines; the live test also
// executes it against real marimo without using the user's notebooks.
const pythonAvailable = spawnSync("python3", ["--version"], { timeout: 5000 }).status === 0;
const mockCm = String.raw`
import ast, asyncio, json, sys, types
from collections import OrderedDict

plan = json.load(sys.stdin)
live = OrderedDict(plan['live'])
queue_log = []
enters = 0
stale_ancestor = plan.get('stale_ancestor', False)

class Context:
    async def __aenter__(self):
        global enters
        enters += 1
        if enters == 2 and plan.get('changed_after_source'):
            live['seedId'] = 'changed again'
        self.cells = OrderedDict((i, types.SimpleNamespace(code=c)) for i,c in live.items())
        self.graph = types.SimpleNamespace(cells={i: types.SimpleNamespace(stale=stale_ancestor and i == 'heading') for i in live}, ancestors=lambda i: {'heading'} if i == 'seedId' else set())
        self.queue = []
        return self
    async def __aexit__(self, typ, val, tb):
        if typ:
            return
        for op in self.queue:
            if op[0] == 'edit':
                self.cells[op[1]].code = op[2].rstrip()
            elif op[0] == 'create':
                _, cid, code, before, after, hidden = op
                entries = list(self.cells.items())
                idx = (list(self.cells).index(before) if before else list(self.cells).index(after) + 1 if after else len(entries))
                entries.insert(idx, (cid, types.SimpleNamespace(code=code.rstrip())))
                self.cells = OrderedDict(entries)
            elif op[0] == 'run' and plan.get('run_fails'):
                raise ValueError('run failed')
        live.clear()
        live.update((i, cell.code) for i, cell in self.cells.items())
    def log(self, *op):
        self.queue.append(op)
        queue_log.append(op)
    def edit_cell(self, cid, code):
        self.log('edit', cid, code)
    def create_cell(self, code, *, before, after, hide_code):
        cid = 'created' + str(len(self.queue))
        self.log('create', cid, code, before, after, hide_code)
        return cid
    def run_cell(self, cid):
        self.log('run', cid)

module = types.ModuleType('marimo')
module._code_mode = types.ModuleType('marimo._code_mode')
module._code_mode.get_context = Context
sys.modules['marimo'] = module
sys.modules['marimo._code_mode'] = module._code_mode
def shadowed(*args, **kwargs):
    raise AssertionError('called a shadowed builtin')
scratch = dict.fromkeys(plan.get('shadowed', []), shadowed)
try:
    asyncio.run(eval(compile(plan['script'], '<operation>', 'exec', flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT), scratch))
except Exception as e:
    print('fixture error:', type(e).__name__, e, file=sys.stderr)
finally:
    print('fixture log:', json.dumps(queue_log))
`;
function simulate(plan: ReturnType<typeof planCellOperation>, options: Record<string, unknown> = {}) {
  const script = buildCellOperationCode(plan, "request");
  const run = spawnSync("python3", ["-c", mockCm], { encoding: "utf8", timeout: 5000, input: JSON.stringify({ script, live: plan.expected, ...options }) });
  expect(run.status, run.stderr).toBe(0);
  const log = JSON.parse(run.stdout.split("\n").find(line => line.startsWith("fixture log: "))!.slice("fixture log: ".length)) as unknown[][];
  return { log, stderr: run.stderr, receipt: parseCellOperationReceipt(run.stdout, plan, "request") };
}

test.skipIf(!pythonAvailable)("live source, hash and order checks run before any operation is queued", () => {
  const plan = planCellOperation(data, [create, edit], ["seedId"]);
  for (const scenario of [
    { plan, options: { live: [...plan.expected].reverse() } },
    { plan, options: { live: plan.expected.map(([id, code]) => [id, id === "heading" ? code + "\n# changed anchor or unrelated cell" : code]) } },
    { plan, options: { live: plan.expected.filter(([id]) => id !== "seedId") } },
    { plan: { ...plan, changes: plan.changes.map(c => c.kind === "edit" ? { ...c, expectedHash: sourceHash("wrong") } : c) }, options: {} },
  ]) {
    const result = simulate(scenario.plan, scenario.options);
    expect(result, result.stderr).toMatchObject({ log: [], receipt: { source: "conflict" } });
  }
});

test.skipIf(!pythonAvailable)("notebook globals cannot shadow source guards, run guards or receipts", () => {
  const plan = planCellOperation(data, [edit, create], ["seedId"]);
  const shadowed = ["all", "any", "dict", "list", "print", "RuntimeError", "set"];

  expect(simulate(plan, { shadowed })).toMatchObject({
    log: [["edit", "seedId", appliedCode], ["create", "created1", create.code, null, "seedId", false], ["run", "seedId"]],
    receipt: { source: "confirmed", effects: [effects[0], { ...effects[1], id: "created1" }] },
    stderr: "",
  });
  expect(simulate(plan, { shadowed, live: [...plan.expected].reverse() })).toMatchObject({
    log: [],
    receipt: { source: "conflict" },
    stderr: expect.stringContaining("RuntimeError source conflict"),
  });
  expect(simulate(plan, { shadowed, stale_ancestor: true })).toMatchObject({
    log: [["edit", "seedId", appliedCode], ["create", "created1", create.code, null, "seedId", false]],
    receipt: { source: "confirmed", runSkipped: expect.stringContaining("unselected stale or uninstantiated ancestor") },
    stderr: expect.stringContaining("RuntimeError marimo could run"),
  });
});

test.skipIf(!pythonAvailable)("generated literals are inert, creates can anchor to earlier creates, and only explicit runs are queued", () => {
  const tricky = 'text = "😀\\\\\""\n# Python punctuation: \'\'\'); explode()\r\n';
  const plan = planCellOperation(data, [{ ...create, code: tricky }, { ...create, key: "next", after: "added", hideCode: true }, edit], ["next"]);
  const result = simulate(plan, { run_fails: true });
  expect(result.log, result.stderr).toEqual([
    ["create", "created0", tricky, null, "seedId", false], ["create", "created1", create.code, null, "created0", true],
    ["edit", "seedId", appliedCode], ["run", "created1"],
  ]);
  expect(result.stderr).toContain("run failed");
  expect(result.receipt).toMatchObject({ source: "confirmed", effects: [{ id: "created0", hash: sourceHash(tricky.trimEnd()) }, { id: "created1" }, { id: "seedId" }] });
  const explicit = planCellOperation(data, [edit], ["seedId"]);
  const changed = simulate(explicit, { changed_after_source: true });
  expect(changed).toMatchObject({ log: [["edit", "seedId", appliedCode]], receipt: { source: "confirmed", runSkipped: expect.stringContaining("after the successful edit phase") } });
  const stale = simulate(explicit, { stale_ancestor: true });
  expect(stale).toMatchObject({ log: [["edit", "seedId", appliedCode]], receipt: { source: "confirmed", runSkipped: expect.stringContaining("unselected stale or uninstantiated ancestor") } });
});
