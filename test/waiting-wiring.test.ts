// index.ts with servers waiting for their notebook to be opened: the footer lines (an open
// notebook's line unchanged, waiting ones `not open` and linked), and /marimo open.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { setCapabilityOverrides } from "@earendil-works/pi-tui";
import type { Io } from "../src/core/io.js";
import { type FakeMarimo, FakeMarimo as Fake, delegatingIo } from "./fake-host.js";

const host = vi.hoisted(() => ({ fake: undefined as unknown as FakeMarimo, spawned: [] as Array<[string, string[]]>, version: "0.26.1" }));
const A = "http://127.0.0.1:2718";
const B = "http://127.0.0.1:2719";
/** Two servers, each started on one notebook that nobody has opened. */
const servers = () => new Fake({ root: "/w" }, { [A]: [{ id: "nb-0", path: "/w/0_first.py" }], [B]: [{ id: "nb-1", path: "/w/1_second.py" }] });

vi.mock("node:child_process", () => ({
  spawn: (cmd: string, args: string[]) => {
    host.spawned.push([cmd, args]);
    return { on: () => ({ unref: () => undefined }), unref: () => undefined };
  },
  execFile: (_cmd: string, _args: string[], _opts: unknown, done: (e: Error | null, out: string) => void) => done(null, host.version),
}));
vi.mock("../src/core/node-io.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/core/node-io.js")>(),
  nodeIo: (): Io => delegatingIo(() => host.fake),
}));
vi.mock("../src/core/hosts.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/core/hosts.js")>(),
  readHostRecords: async () => host.fake.hosts(),
  findHost: async (url: string) => (await host.fake.hosts()).find((h) => h.url.startsWith(url)),
}));

const { default: piMarimo } = await import("../src/index.js");

/** A server that starts a notebook's kernel when asked, as marimo does for PUT /notebooks/{id}/runtime. */
function serveRuntimes(failures = 0) {
  const puts: string[] = [];
  let failed = 0;
  vi.stubGlobal("fetch", async (url: string, init?: { method?: string }) => {
    const match = /^(http:\/\/[^/]+)\/api\/marimo\/v1\/notebooks\/([^/]+)\/runtime$/u.exec(url);
    if (!match || init?.method !== "PUT") throw new Error(`unexpected request ${init?.method ?? "GET"} ${url}`);
    puts.push(`${match[1]} ${match[2]}`);
    if (failed++ < failures) return { ok: false, status: 500, text: async () => "" };
    queueMicrotask(() => host.fake.setRuntime(match[1]!, match[2]!, `rt-${match[2]}`));
    return { ok: true, status: 202, text: async () => "" };
  });
  return puts;
}

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function setup(select?: (title: string, options: string[]) => string | undefined, mode = "rpc") {
  const handlers = new Map<string, Array<(e: unknown, c: unknown) => unknown>>();
  let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
  const entries: Array<{ id: string; type: "custom"; customType: string; data: unknown }> = [];
  const statuses = new Map<string, string | undefined>();
  const notes: string[] = [];
  let offered: any;
  const pi = {
    on: (name: string, h: (e: unknown, c: unknown) => unknown) => void handlers.set(name, [...(handlers.get(name) ?? []), h]),
    events: { on: () => undefined, emit: (ch: string, d: any) => void (ch === "activity:section" && (offered = d.section)) },
    registerCommand: (_name: string, c: typeof command) => void (command = c),
    registerEntryRenderer: () => undefined,
    registerMessageRenderer: () => undefined,
    registerTool: () => undefined,
    sendMessage: () => undefined,
    appendEntry: (customType: string, data: unknown) => void entries.push({ id: `entry-${entries.length}`, type: "custom", customType, data }),
  };
  const ui = {
    setStatus: (key: string, text: string | undefined) => void statuses.set(key, text),
    notify: (text: string) => void notes.push(text),
    select: async (title: string, options: string[]) => select?.(title, options),
    setWidget: () => undefined,
    onTerminalInput: () => () => undefined,
    getEditorText: () => "",
  };
  const ctx = { cwd: "/w", mode, isIdle: () => true, ui, sessionManager: { getSessionId: () => "waiting-session", getBranch: () => entries, buildContextEntries: () => entries, getLeafId: () => entries.at(-1)?.id ?? null } };
  piMarimo(pi as never);
  const fire = async (name: string, event: unknown = {}) => { let result: unknown; for (const h of handlers.get(name) ?? []) result = await h(event, ctx); return result; };
  const live = () => [...statuses].filter(([k, v]) => v !== undefined && k.startsWith("marimo") && k !== "marimo-lens").sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
  return { fire, statuses, live, notes, section: () => offered, run: (args: string) => command!.handler(args, ctx) };
}

afterEach(() => {
  host.spawned.length = 0;
  setCapabilityOverrides({});
  vi.unstubAllGlobals();
});

const link = (url: string, text: string) => `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
const editor = (server: string, file: string) => `${server}/?file=${encodeURIComponent(file)}`;
const opener = process.platform === "darwin" ? "open" : "xdg-open";

test("a running server whose notebook is open nowhere gets a linked `not open` footer line", async () => {
  setCapabilityOverrides({ hyperlinks: true });
  host.fake = servers();
  const x = setup();
  await x.fire("session_start");
  await until(() => x.live().length === 2);
  expect(x.live()).toEqual([
    `marimo: ${link(editor(A, "/w/0_first.py"), "0_first.py")} · :2718 · not open`,
    `marimo: ${link(editor(B, "/w/1_second.py"), "1_second.py")} · :2719 · not open`,
  ]);
  await x.fire("session_shutdown");
  expect(x.live()).toEqual([]);
});

test("without terminal hyperlinks the line is the plain shape", async () => {
  setCapabilityOverrides({ hyperlinks: false });
  host.fake = servers();
  const x = setup();
  await x.fire("session_start");
  await until(() => x.live().length === 2);
  expect(x.live()[0]).toBe("marimo: 0_first.py · :2718 · not open");
  await x.fire("session_shutdown");
});

test("a notebook that gets a kernel leaves the waiting lines (and is not shown until the agent uses it)", async () => {
  setCapabilityOverrides({ hyperlinks: false });
  host.fake = servers();
  const x = setup();
  await x.fire("session_start");
  await until(() => x.live().length === 2);
  host.fake.setRuntime(A, "nb-0", "rt-0");
  await x.fire("before_agent_start"); // rescans now instead of at the next poll
  await until(() => x.live().length === 1);
  expect(x.live()).toEqual(["marimo: 1_second.py · :2719 · not open"]);
  await x.fire("session_shutdown");
});

test("/marimo open opens the one waiting notebook, or the picked one", async () => {
  setCapabilityOverrides({ hyperlinks: false });
  host.fake = servers();
  host.fake.setRuntime(A, "nb-0", "rt-0");
  const one = setup();
  await one.fire("session_start");
  await until(() => one.live().length === 1);
  await one.run("open");
  expect(host.spawned).toEqual([[opener, [editor(B, "/w/1_second.py")]]]);
  expect(one.notes).toEqual(["marimo: opening 1_second.py"]);
  await one.fire("session_shutdown");

  host.spawned.length = 0;
  host.fake = servers();
  const two = setup((_title, options) => options[0]);
  await two.fire("session_start");
  await until(() => two.live().length === 2);
  await two.run("open");
  expect(host.spawned.map(([, args]) => args)).toEqual([[editor(A, "/w/0_first.py")]]);
  await two.fire("session_shutdown");

  host.fake = servers();
  host.fake.setRuntime(A, "nb-0", "rt-0");
  host.fake.setRuntime(B, "nb-1", "rt-1");
  const none = setup();
  await none.fire("session_start");
  await none.fire("before_agent_start");
  await until(() => none.live().length === 0);
  host.spawned.length = 0;
  await none.run("open");
  expect(none.notes).toEqual(["marimo: no notebook is waiting to be opened"]);
  expect(host.spawned).toEqual([]);
  await none.fire("session_shutdown");
});

test("in the TUI the footer lines give way to rows under the prompt: waiting servers are rows, and Enter opens them", async () => {
  setCapabilityOverrides({ hyperlinks: true });
  host.fake = servers();
  serveRuntimes(1);
  const x = setup(undefined, "tui");
  await x.fire("session_start");
  await until(() => (x.section()?.pill(Date.now())?.rows?.length ?? 0) === 2);
  const rows = x.section().pill(Date.now()).rows;
  expect(rows.map((r: any) => [r.label, r.detail, r.status])).toEqual([
    ["0_first.py", ":2718 · not open", "done"],
    ["1_second.py", ":2719 · not open", "done"],
  ]);
  // Nothing in the footer.
  expect(x.live()).toEqual([]);
  // A server's row is not stoppable: it is not a run.
  expect(x.section().canStop(rows[1].key)).toBe(false);
  await x.fire("session_shutdown");
});

test("a marimo-pair call at a server whose notebook is open nowhere starts its kernel first, without a browser", async () => {
  const { MarimoWatcher } = await import("../src/core/watcher.js");
  const resolved = vi.spyOn(MarimoWatcher.prototype, "resolvedTargets");
  setCapabilityOverrides({ hyperlinks: false });
  host.fake = servers();
  const puts = serveRuntimes();
  const x = setup(undefined, "tui");
  await x.fire("session_start");
  await until(() => (x.section()?.pill(Date.now())?.rows?.length ?? 0) === 2);
  const pair = "marimo pair execute --url http://127.0.0.1:2719 --file /w/1_second.py -c 'print(1)'";
  expect(resolved).not.toHaveBeenCalled();
  await x.fire("tool_call", { toolCallId: "t1", toolName: "bg_run", input: { command: pair } });
  expect(resolved).toHaveReturnedWith([expect.objectContaining({ connection: "connected", attachment: expect.objectContaining({ path: "/w/1_second.py", notebookId: "nb-1" }) })]);
  // Only the server the call names was started, through the host API.
  expect(puts).toEqual([`${B} nb-1`]);
  expect(host.spawned).toEqual([]);
  // Reusing the exact notebook and making an unrelated call never start a second kernel or a browser.
  await x.fire("tool_call", { toolCallId: "t2", input: { command: pair } });
  await x.fire("tool_call", { toolCallId: "t3", input: { command: "ls" } });
  expect(puts).toHaveLength(1);
  expect(host.spawned).toEqual([]);
  await x.fire("session_shutdown");
  resolved.mockRestore();
});

test("a call may name the waiting notebook by its id", async () => {
  host.fake = servers();
  const puts = serveRuntimes();
  const x = setup();
  await x.fire("session_start");
  await until(() => x.live().length === 2);
  await x.fire("tool_call", { toolCallId: "t1", toolName: "bash", input: { command: "marimo pair execute --url http://127.0.0.1:2719 --notebook nb-1 -c 'print(1)'" } });
  expect(puts).toEqual([`${B} nb-1`]);
  await x.fire("session_shutdown");
});

test("a failed or timed-out first attachment blocks the action instead of dispatching it", async () => {
  const { MarimoWatcher } = await import("../src/core/watcher.js");
  host.fake = servers();
  serveRuntimes(1);
  const ready = vi.spyOn(MarimoWatcher.prototype, "waitForReady").mockResolvedValue(false);
  const resolved = vi.spyOn(MarimoWatcher.prototype, "resolvedTargets");
  const x = setup();
  try {
    await x.fire("session_start");
    await until(() => x.live().length === 2);
    const event = { toolName: "bash", input: { command: "bash /s/marimo-pair/scripts/execute-code.sh --url http://127.0.0.1:2719 --file /w/1_second.py -c 'print(1)'" } };
    expect(await x.fire("tool_call", event)).toMatchObject({ block: true, reason: expect.stringContaining("marimo answered 500") });
    expect(await x.fire("tool_call", event)).toMatchObject({ block: true, reason: expect.stringContaining("no action was sent") });
    expect(ready).toHaveBeenCalledExactlyOnceWith({ url: "http://127.0.0.1:2719", path: "/w/1_second.py" }, 15_000);
    expect(resolved).not.toHaveBeenCalled();
  } finally { await x.fire("session_shutdown"); ready.mockRestore(); resolved.mockRestore(); }
});

test("a replaced watcher cannot receive a target after the kernel starts", async () => {
  const { MarimoWatcher } = await import("../src/core/watcher.js");
  host.fake = servers();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  vi.stubGlobal("fetch", async () => { await gate; return { ok: true, status: 202, text: async () => "" }; });
  const resolved = vi.spyOn(MarimoWatcher.prototype, "resolvedTargets");
  const x = setup();
  try {
    await x.fire("session_start");
    await until(() => x.live().length === 2);
    const pending = x.fire("tool_call", { toolName: "bg_run", input: { command: "execute-code.sh --url http://127.0.0.1:2719 --file /w/1_second.py" } });
    await new Promise((r) => setTimeout(r, 50));
    await x.fire("session_start");
    release();
    expect(await pending).toMatchObject({ block: true });
    expect(resolved).not.toHaveBeenCalled();
  } finally { await x.fire("session_shutdown"); resolved.mockRestore(); }
});

test("Enter on a `not open` row starts the notebook's kernel here; if it cannot, the browser opens instead", async () => {
  setCapabilityOverrides({ hyperlinks: false });
  host.fake = servers();
  const puts = serveRuntimes();
  const x = setup(undefined, "tui");
  await x.fire("session_start");
  await until(() => (x.section()?.pill(Date.now())?.rows?.length ?? 0) === 2);
  const rows = x.section().pill(Date.now()).rows;
  await x.section().open(rows[1].key, {});
  expect(puts).toEqual([`${B} nb-1`]);
  await x.fire("session_shutdown");

  host.spawned.length = 0;
  host.fake = servers();
  vi.stubGlobal("fetch", async () => ({ ok: false, status: 500, text: async () => "" }));
  const failing = setup(undefined, "tui");
  await failing.fire("session_start");
  await until(() => (failing.section()?.pill(Date.now())?.rows?.length ?? 0) === 2);
  await failing.section().open(failing.section().pill(Date.now()).rows[0].key, {});
  expect(host.spawned).toEqual([[opener, [editor(A, "/w/0_first.py")]]]);
  await failing.fire("session_shutdown");
});

test("marimo_execute and marimo_cells open a notebook nobody has opened, by file name or path, before they run", async () => {
  host.fake = servers();
  const puts = serveRuntimes();
  const x = setup();
  await x.fire("session_start");
  await until(() => x.live().length === 2);
  expect(await x.fire("tool_call", { toolCallId: "t1", toolName: "marimo_execute", input: { notebook: "1_second.py", code: "print(1)" } })).toBeUndefined();
  expect(puts).toEqual([`${B} nb-1`]);
  expect(await x.fire("tool_call", { toolCallId: "t2", toolName: "marimo_cells", input: { action: "inspect", notebook: "/w/0_first.py" } })).toBeUndefined();
  expect(puts).toEqual([`${B} nb-1`, `${A} nb-0`]);
  // Followed now: a second call starts nothing, and nothing ever opened a browser.
  await x.fire("tool_call", { toolCallId: "t3", toolName: "marimo_execute", input: { notebook: "1_second.py", code: "print(2)" } });
  expect(puts).toHaveLength(2);
  expect(host.spawned).toEqual([]);
  await x.fire("session_shutdown");
});

test("a notebook path that does not exist is refused, unless marimo_cells creates its first cells", async () => {
  host.fake = servers();
  serveRuntimes();
  const x = setup();
  await x.fire("session_start");
  await until(() => x.live().length === 2);
  expect(await x.fire("tool_call", { toolCallId: "t1", toolName: "marimo_execute", input: { notebook: "/w/nope.py", code: "print(1)" } })).toMatchObject({ block: true, reason: expect.stringContaining("/w/nope.py does not exist") });
  expect(await x.fire("tool_call", { toolCallId: "t2", toolName: "marimo_cells", input: { action: "apply", notebook: "/w/nope.py", changes: [{ kind: "edit", cell: "a", expectedHash: "0".repeat(64), code: "" }] } })).toMatchObject({ block: true });
  expect(host.spawned).toEqual([]);

  // A new notebook is written from the template, then started with the project's marimo, which is checked first.
  const dir = mkdtempSync(join(tmpdir(), "pi-marimo-new-"));
  const file = join(dir, "sub", "fresh.py");
  host.version = "0.25.2";
  try {
    const blocked = await x.fire("tool_call", { toolCallId: "t3", toolName: "marimo_cells", input: { action: "apply", notebook: file, changes: [{ kind: "create", key: "a", code: "x = 1" }] } });
    expect(blocked).toMatchObject({ block: true, reason: expect.stringContaining("is marimo 0.25.2, but pi-marimo needs 0.26 or later") });
    expect(readFileSync(file, "utf8")).toContain("marimo.App(");
    expect(host.spawned).toEqual([]);
  } finally {
    host.version = "0.26.1";
    rmSync(dir, { recursive: true, force: true });
    await x.fire("session_shutdown");
  }
});
