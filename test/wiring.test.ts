// index.ts wired up end to end: the real watcher on a fake marimo server (a recorded /sse stream),
// pi's events and pi-bg's on a fake bus. Covers the kernel hold's "finished" notice being left out
// when a waking pi-bg job drives the run (and coming back when that job is stopped), the busy
// notebook reported as outside work, and pi-bg's tasks annotated with the kernel state.
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { runToolCall, type ToolCallHooks } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import { CODE_MODE_HELP } from "../src/cells.js";
import { sourceHash } from "../src/core/cell-operation.js";
import type { Cancellable, Io, StreamEnd } from "../src/core/io.js";
import { NotebookState } from "../src/core/notebook.js";
import { MarimoWatcher, type Followed } from "../src/core/watcher.js";
import type { ExecuteParams } from "../src/executions.js";
import { statusIcon } from "../src/ui/status.js";

const CWD = "/w";
const SERVER = "http://127.0.0.1:2799";

vi.mock("@earendil-works/pi-coding-agent", async importOriginal => ({
  ...await importOriginal<typeof import("@earendil-works/pi-coding-agent")>(),
  keyHint: (_action: string, text: string) => `<configured-expand> ${text}`,
}));

/** A marimo server with one session (`/w/nb.py`, unless a test adds more) whose /sse streams the test feeds. */
const server = vi.hoisted(() => ({ feeds: [] as Array<(text: string) => void>, urls: [] as string[], sessions: {} as Record<string, { path: string; session_id?: string }> }));

vi.mock("../src/core/node-io.js", () => ({
  nodeIo: (): Io => ({
    registryEntries: async () => [{ port: 2799, host: "127.0.0.1" }],
    getJson: async (url: string) => (url.endsWith("/api/sessions") ? server.sessions : undefined),
    stream(url: string, _headers: Record<string, string>, onText: (text: string) => void): Cancellable<StreamEnd> {
      let end!: (e: StreamEnd) => void;
      const done = new Promise<StreamEnd>((r) => (end = r));
      server.feeds.push(onText);
      server.urls.push(url);
      return { done, cancel: () => end({ ok: true }) };
    },
    realpath: async (p: string) => p,
    sleep(ms: number): Cancellable<void> {
      let t: ReturnType<typeof setTimeout> | undefined;
      let wake!: () => void;
      const done = new Promise<void>((r) => {
        wake = r;
        t = setTimeout(r, ms);
      });
      return { done, cancel: () => { clearTimeout(t); wake(); } };
    },
  }),
}));

const executionBoundary = vi.hoisted(() => ({ host: undefined as import("../src/core/execution.js").ExecutionHost | undefined }));
vi.mock("../src/core/execution.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/core/execution.js")>();
  return { ...actual, ownExecutions: () => executionBoundary.host ?? actual.ownExecutions() };
});

const { default: piMarimo } = await import("../src/index.js");
const { HeadlessSessions, ownHeadlessSessions } = await import("../src/core/headless.js");
const { ExecutionHost } = await import("../src/core/execution.js");
const { ExecutionSession } = await import("../src/executions.js");
const { EditCellService } = await import("../src/core/edit-cell.js");

test("inline services use the followed session, never replay a failed mutation, and dispose", async () => {
  const x = setup();
  const order: string[] = [];
  const attach = vi.spyOn(HeadlessSessions.prototype, "attach").mockImplementation(async () => { order.push("acquire"); return "write-session"; });
  const has = vi.spyOn(HeadlessSessions.prototype, "has").mockReturnValue(true);
  const save = vi.spyOn(EditCellService.prototype, "saveCell").mockImplementation(async () => { order.push("save"); throw new Error("HTTP 500 after a possibly applied save"); });
  const run = vi.spyOn(EditCellService.prototype, "runSavedCell").mockImplementation(async () => { order.push("run"); });
  const dispose = vi.spyOn(EditCellService.prototype, "dispose");
  let view: any;
  try {
    await x.fire("session_start");
    await until(() => server.feeds.length > 0);
    server.feeds.at(-1)!(untilRunning + rest);
    const section = x.of("activity:section")[0]?.section;
    await section.open(section.entries(Date.now())[0].key, x.ui);
    view = x.customs.at(-1).view;
    const actions = view.actions;
    const f = actions.followed()[0];
    expect(actions.editors).toBeDefined();
    const editorDispose = vi.spyOn(actions.editors, "dispose");
    await expect(actions.saveCell(f, "PKri", "draft", "base")).rejects.toThrow("HTTP 500");
    expect(order).toEqual(["save"]);
    expect(attach).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
    expect((save.mock.instances[0] as any).options.target).toEqual({ url: SERVER, sessionId: "s1" });
    expect(run).not.toHaveBeenCalled();
    await actions.runSavedCell(f, "PKri", "canonical");
    expect(order).toEqual(["save", "run"]);
    expect(run).toHaveBeenCalledExactlyOnceWith("PKri", "canonical");
    f.connection = "disconnected";
    await expect(actions.saveCell(f, "PKri", "draft", "base")).rejects.toThrow("session changed");
    expect(save).toHaveBeenCalledOnce();
    await x.fire("session_shutdown");
    expect(dispose).toHaveBeenCalled();
    expect(editorDispose).toHaveBeenCalledOnce();
  } finally {
    view?.dispose();
    await x.fire("session_shutdown");
    attach.mockRestore(); has.mockRestore(); save.mockRestore(); run.mockRestore(); dispose.mockRestore();
  }
});

test("package clients are lazy, followed-session-bound, reused and disposed", async () => {
  const { PackageClient } = await import("../src/core/packages.js");
  const x = setup();
  const attach = vi.spyOn(HeadlessSessions.prototype, "attach").mockResolvedValue("package-write-session");
  const has = vi.spyOn(HeadlessSessions.prototype, "has").mockReturnValue(true);
  const dispose = vi.spyOn(PackageClient.prototype, "dispose");
  let view: any;
  try {
    await x.fire("session_start"); await until(() => server.feeds.length > 0);
    server.feeds.at(-1)!(untilRunning + rest);
    const section = x.of("activity:section")[0]?.section;
    await section.open(section.entries(Date.now())[0].key, x.ui);
    view = x.customs.at(-1).view;
    expect(attach).not.toHaveBeenCalled();
    const f = view.actions.followed()[0];
    const client = await view.actions.packages(f);
    expect(client).toBeInstanceOf(PackageClient);
    expect(client.options.target.sessionId).toBe("s1");
    expect(attach).not.toHaveBeenCalled();
    expect(client.options.filename).toBe("/w/nb.py");
    expect(client.options.executeOnce).toBeTypeOf("function");
    expect(await view.actions.packages(f)).toBe(client);
    f.connection = "disconnected";
    await expect(view.actions.packages(f)).rejects.toThrow("session changed");
    await x.fire("session_shutdown"); expect(dispose).toHaveBeenCalled();
  } finally { view?.dispose(); await x.fire("session_shutdown"); attach.mockRestore(); has.mockRestore(); dispose.mockRestore(); }
});

test("reconciliation applies the read snapshot but never overwrites a later transaction", async () => {
  const x = setup();
  const save = vi.spyOn(EditCellService.prototype, "saveCell").mockResolvedValue({ canonicalCode: "", requestId: "test" });
  let release: (() => void) | undefined;
  let delayed = false;
  const posts: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: any) => {
    if (init?.method !== "POST") return { ok: true, status: 200, text: async () => '<html data-token="tok123">' };
    posts.push(init.headers["Marimo-Session-Id"]);
    const marker = /pi-marimo-reconcile-[\w-]+:/u.exec(JSON.parse(init.body).code)![0];
    return { ok: true, status: 200, body: (async function* () {
      if (delayed) await new Promise<void>(r => { release = r; });
      yield new TextEncoder().encode(`event: stdout\ndata: ${JSON.stringify({ data: marker + JSON.stringify({ PKri: "reconciled" }) })}\n\nevent: done\ndata: {"success":true}\n\n`);
    })() };
  });
  let view: any;
  try {
    const nb = await followedNotebook(x); view = nb.view;
    await view.actions.saveCell(nb.f, "PKri", "draft", "base");
    const options = (save.mock.instances[0] as any).options;
    await options.reconcile();
    expect(nb.f.notebook.cells.get("PKri").code).toBe("reconciled");
    delayed = true;
    const pending = options.reconcile();
    await until(() => !!release);
    nb.f.notebook.apply("notebook-document-transaction", { transaction: { source: "code-mode", changes: [{ type: "set-code", cellId: "PKri", code: "newer" }] } });
    release!(); await pending;
    expect(nb.f.notebook.cells.get("PKri").code).toBe("newer");
    expect(posts).toEqual(["s1", "s1"]);
  } finally { view?.dispose(); await x.fire("session_shutdown"); save.mockRestore(); vi.unstubAllGlobals(); }
});

test("native inline confirmations default to cancel, fit phone labels, and copy via OSC52", async () => {
  const x = setup();
  const writes: string[] = [];
  const originalWidget = x.ui.setWidget;
  x.ui.setWidget = (key: string, widget: unknown) => {
    originalWidget(key, widget);
    if (key === "pi-marimo-tui" && typeof widget === "function") widget({ terminal: { write: (data: string) => writes.push(data) } });
  };
  const select = vi.fn(async (_question: string, _choices: string[]): Promise<string | undefined> => undefined);
  (x.ui as any).select = select;
  let view: any;
  try {
    await x.fire("session_start");
    await until(() => server.feeds.length > 0);
    server.feeds.at(-1)!(untilRunning + rest);
    const section = x.of("activity:section")[0]?.section;
    await section.open(section.entries(Date.now())[0].key, x.ui);
    view = x.customs.at(-1).view;
    expect(await view.actions.confirm("Leave?", ["Keep editing", "Save", "Discard"])).toBeUndefined();
    expect(select.mock.calls[0][1][0]).toBe("1. Keep editing");
    const long = "Discard ".repeat(12);
    select.mockImplementationOnce(async (_q, choices) => choices[1]);
    expect(await view.actions.confirm("Question", ["Cancel", long])).toBe(long);
    expect(select.mock.calls[1][1].every(label => visibleWidth(label) <= 42)).toBe(true);
    view.actions.copy("draft λ\n");
    expect(writes).toEqual([`\x1b]52;c;${Buffer.from("draft λ\n").toString("base64")}\x07`]);
  } finally { view?.dispose(); await x.fire("session_shutdown"); }
});

/** The recorded run, split where the slow cell starts running. */
const events = readFileSync(new URL("./fixtures/kiosk-run.sse", import.meta.url), "utf8").split(/\n\n/u).filter(Boolean);
const startsAt = events.findIndex((e) => {
  const m = JSON.parse(e.replace(/^data: /u, ""));
  return m.op === "cell-op" && m.data.cell_id === "lEQa" && m.data.status === "running";
});
const untilRunning = events.slice(0, startsAt + 1).map((e) => `${e}\n\n`).join("");
const rest = events.slice(startsAt + 1).map((e) => `${e}\n\n`).join("");

async function until(cond: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function setup(branch: unknown[] = [], mode = "tui", fullscreen = false) {
  const handlers = new Map<string, Array<(e: unknown, c: unknown) => unknown>>();
  const listeners = new Map<string, Array<(d: unknown) => void>>();
  const sent: Array<[string, any]> = [];
  const entries: Array<{ type: string; customType: string; data: any }> = [];
  const getBranch = () => [...branch, ...entries].map((entry, index) => ({ ...(entry as object), id: (entry as { id?: string }).id ?? `entry-${index}` }));
  const statuses = new Map<string, string | undefined>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void>; getArgumentCompletions?: (prefix: string) => Promise<Array<{ value: string }>> }>();
  const tools = new Map<string, any>();
  const messageRenderers = new Map<string, any>();
  const notes: Array<[string, string | undefined]> = [];
  const pi = {
    on: (name: string, h: (e: unknown, c: unknown) => unknown) => void handlers.set(name, [...(handlers.get(name) ?? []), h]),
    events: {
      on: (ch: string, h: (d: unknown) => void) => void listeners.set(ch, [...(listeners.get(ch) ?? []), h]),
      emit: (ch: string, d: unknown) => {
        sent.push([ch, d]);
        for (const h of listeners.get(ch) ?? []) h(d);
      },
    },
    registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => void commands.set(name, spec),
    registerEntryRenderer: () => undefined,
    registerMessageRenderer: (name: string, renderer: unknown) => void messageRenderers.set(name, renderer),
    registerTool: (tool: { name: string }) => void tools.set(tool.name, tool),
    sendMessage: (message: unknown, options: unknown) => void sent.push(["message", { message, options }]),
    appendEntry: () => undefined,
    appendEntry: (customType: string, data: unknown) => void entries.push({ type: "custom", customType, data }),
  };
  const widgets = new Map<string, any>();
  const customs: any[] = [];
  const leaf = () => ({ render: () => [], invalidate() {} });
  const tui: any = {
    layoutRoot: leaf(), focused: leaf(), requestRender() {},
    setLayoutRoot(root: unknown) { this.layoutRoot = root; },
    setFocus(component: unknown) { this.focused = component; },
    getFocusedComponent() { return this.focused; },
    handleMouseEvent() {}, terminal: { rows: 40, write() {} },
  };
  const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
  const ui = {
    setStatus: (key: string, text: string | undefined) => void statuses.set(key, text),
    notify: (message: string, type?: string) => void notes.push([message, type]),
    setWidget: (key: string, w: unknown) => {
      if (w) widgets.set(key, w); else widgets.delete(key);
      if (fullscreen && typeof w === "function") w(tui, theme);
    },
    onTerminalInput: () => () => undefined,
    getEditorText: () => "",
    custom: (factory: any, options: unknown) => {
      const view = factory({ requestRender: () => undefined, terminal: { rows: 30 } }, { fg: (_c: string, t: string) => t, bold: (t: string) => t }, {}, () => undefined);
      customs.push({ view, options });
      return Promise.resolve();
    },
  };
  const ctx = { cwd: CWD, mode, hasUI: fullscreen, isIdle: () => true, ui, sessionManager: { getSessionId: () => "wiring-session", getBranch, buildContextEntries: getBranch, getLeafId: () => getBranch().at(-1)?.id ?? null } };
  piMarimo(pi as never);
  const fire = async (name: string, event: unknown = {}) => {
    for (const h of handlers.get(name) ?? []) await h(event, ctx);
  };
  const of = (ch: string) => sent.filter(([c]) => c === ch).map(([, d]) => d);
  /** The pill widget's text, as pi would draw it. */
  const pillText = () => {
    const w = widgets.get("pi-marimo-pill") ?? [...widgets.values()][0];
    return w ? w({ requestRender: () => undefined }, { fg: (_c: string, t: string) => t, bold: (t: string) => t }).render(80).join("\n") : undefined;
  };
  /** Runs before_agent_start as Pi would and returns the message it adds, persisting it on the branch. */
  const prompt = async (event: unknown = {}) => {
    let message: any;
    for (const h of handlers.get("before_agent_start") ?? []) message = ((await h(event, ctx)) as any)?.message ?? message;
    if (message) branch.push({ type: "custom_message", customType: message.customType, content: message.content, display: message.display, details: message.details });
    return message as { customType: string; content: string; display: boolean } | undefined;
  };
  /** Runs `/name args` as pi would. */
  const command = (name: string, args: string) => commands.get(name)!.handler(args, ctx);
  return { pi, prompt, fire, sent, of, widgets, customs, pillText, ui, tui, ctx, entries, statuses, handlers, command, commands, notes, tools, messageRenderers };
}

const pair = `bash .agents/skills/marimo-pair/scripts/execute-code.sh --url ${SERVER} --file nb.py - <<'PY'\nfit()\nPY`;
const job = (status: string) => ({ id: "j1", name: "fit", kind: "job", cwd: CWD, command: pair, status, origin: "agent", willWake: status === "running" });
const serverTask = { id: "s1", kind: "service", cwd: CWD, command: "uv run marimo edit --no-token nb.py", status: "running", origin: "agent", willWake: false };

beforeEach(() => {
  server.feeds.length = 0;
  server.urls.length = 0;
  server.sessions = { s1: { path: `${CWD}/nb.py` } };
});
afterEach(async () => {
  vi.useRealTimers();
});

async function startRun(x: ReturnType<typeof setup>) {
  await x.fire("session_start");
  await until(() => server.feeds.length > 0);
  server.feeds.at(-1)!(untilRunning);
  await until(() => x.of("bg:external").some((d) => d.state === "running"));
  // The agent drives the run from a pi-bg job, and a pi-bg service serves the notebook.
  await x.fire("agent_start");
  await x.fire("tool_call", { input: { command: pair } });
  x.pi.events.emit("bg:tasks", { tasks: [job("running"), serverTask] });
  await x.fire("agent_settled");
}

test("diagnose is read-only, selects only unique notebook names, and reports unavailable registry", async () => {
  const x = setup();
  const attach = vi.spyOn(HeadlessSessions.prototype, "attach");
  const refresh = vi.spyOn(MarimoWatcher.prototype, "refresh");
  const list = vi.spyOn(MarimoWatcher.prototype, "list");
  const followed = vi.spyOn(MarimoWatcher.prototype, "followed");
  const first: Followed = { attachment: { url: SERVER, path: "/a/nb.py", sessionId: "one" }, canonicalPath: "/a/nb.py", notebook: new NotebookState(), connection: "connected", current: true, touchedAt: 0 };
  const second = { ...first, attachment: { ...first.attachment, path: "/b/nb.py", sessionId: "two" }, canonicalPath: "/b/nb.py" };
  try {
    await x.fire("session_start");
    followed.mockReturnValue([first, second]);
    list.mockResolvedValue([first.attachment, second.attachment]);
    refresh.mockClear(); attach.mockClear(); list.mockClear();
    expect((await x.commands.get("marimo")!.getArgumentCompletions!("diag")).map(c => c.value)).toContain("diagnose");
    await x.command("marimo", "diagnose nb.py");
    expect(x.notes.at(-1)?.[0]).toContain("ambiguous");
    await x.command("marimo", "diagnose absent.py");
    expect(x.notes.at(-1)?.[0]).toContain("no followed notebook");
    expect(list).not.toHaveBeenCalled();
    await x.command("marimo", "diagnose /a/nb.py");
    expect(x.of("message").at(-1)).toMatchObject({ message: { customType: "pi-marimo-diagnostics", display: true, content: expect.stringContaining("/a/nb.py") }, options: { triggerTurn: false } });
    expect(x.of("message").at(-1).message.content).not.toContain("/b/nb.py");
    followed.mockReturnValue([first]);
    await x.command("marimo", "diagnose nb.py");
    expect(x.of("message").at(-1).message.content).toContain("/a/nb.py");
    followed.mockReturnValue([first, second]);
    list.mockRejectedValueOnce(new Error("private token"));
    await x.command("marimo", "diagnose");
    expect(x.of("message").at(-1).message.content).toContain("Registry: unavailable");
    expect(x.of("message").at(-1).message.content).not.toContain("private token");
    expect(list).toHaveBeenCalledTimes(3);
    expect(refresh).not.toHaveBeenCalled(); expect(attach).not.toHaveBeenCalled();
    const messages = x.of("message").length;
    await x.command("marimo", "show");
    expect(x.of("message")).toHaveLength(messages);
  } finally {
    followed.mockRestore(); list.mockRestore(); refresh.mockRestore(); attach.mockRestore();
    await x.fire("session_shutdown");
  }
});

test("diagnose keeps the pre-lookup observation when the watcher retargets during registry lookup", async () => {
  const x = setup();
  const registry = Promise.withResolvers<Awaited<ReturnType<MarimoWatcher["list"]>>>();
  let owner: MarimoWatcher | undefined;
  const list = vi.spyOn(MarimoWatcher.prototype, "list").mockImplementationOnce(function (this: MarimoWatcher) {
    owner = this;
    return registry.promise;
  });
  const path = `${CWD}/nb.py`;
  server.sessions = { s1: { path, session_id: "old-stable" } };
  const feed = (op: string, data: unknown) => server.feeds.at(-1)!(`data: ${JSON.stringify({ op, data })}\n\n`);
  const edit = (cellId: string, code: string) => feed("notebook-document-transaction", {
    transaction: { source: "browser", changes: [{ type: "set-code", cellId, code }] },
  });
  let pending: Promise<void> | undefined;
  try {
    await x.fire("session_start");
    await until(() => server.feeds.length === 1);
    feed("kernel-ready", { cell_ids: ["old-cell"], codes: ["x = 1"], last_executed_code: { "old-cell": "x = 1" }, stable_session_id: "old-stable" });
    edit("old-cell", "x = 2");

    pending = x.command("marimo", "diagnose nb.py");
    expect(list).toHaveBeenCalledExactlyOnceWith({ strict: true });
    expect(x.of("message")).toHaveLength(0);
    const before = owner!.followed()[0]!;
    expect(before.notebook.seq).toBe(1);

    server.sessions = { s2: { path, session_id: "new-stable" } };
    owner!.refresh();
    await until(() => server.feeds.length === 2);
    feed("kernel-ready", { cell_ids: ["new-cell"], codes: ["y = 1"], last_executed_code: { "new-cell": "y = 1" }, stable_session_id: "new-stable" });
    edit("new-cell", "y = 2");
    const after = owner!.followed()[0]!;
    expect(after.attachment.sessionId).toBe("s2");
    expect(after.notebook).toBe(before.notebook); // Retarget mutates the existing observed document.
    expect(after.notebook.seq).toBe(2);

    registry.resolve([{ url: SERVER, path, sessionId: "s2", pairSessionId: "new-stable" }]);
    await pending;
    const out = x.of("message").at(-1).message.content;
    expect(out).toContain("Selected routing ID: s1; stable ID: old-stable");
    expect(out).toContain("Listed kernels: s2 (stable: new-stable)");
    expect(out).toContain("Observed document sequence: 1");
    expect(out).toContain("old-cell: edited-not-run");
    expect(out).not.toContain("new-cell");
  } finally {
    registry.resolve([]);
    await pending;
    list.mockRestore();
    await x.fire("session_shutdown");
  }
});

test("native tools register and slash commands display results without starting an agent turn", async () => {
  const x = setup([], "rpc");
  const answer = { content: [{ type: "text" as const, text: "native subscription" }], details: { id: "execution-1" } };
  const watch = vi.spyOn(ExecutionSession.prototype, "watch").mockResolvedValue(answer);
  const status = vi.spyOn(ExecutionSession.prototype, "status").mockReturnValue(answer);
  const unsubscribe = vi.spyOn(ExecutionSession.prototype, "unsubscribe").mockReturnValue(answer);
  try {
    expect([...x.tools.keys()]).toEqual(expect.arrayContaining(["marimo_execute", "marimo_watch", "marimo_execution", "marimo_chart"]));
    await x.fire("session_start");
    await x.command("marimo", "watch nb.py");
    expect(watch).toHaveBeenCalledWith({ notebook: "nb.py" });
    await x.command("marimo", "executions");
    expect(status).toHaveBeenCalledOnce();
    await x.command("marimo", "unwatch execution-1");
    expect(unsubscribe).toHaveBeenCalledWith("execution-1");
    const messages = x.of("message");
    expect(messages).toHaveLength(3);
    expect(messages.every(item => item.message.customType === "pi-marimo-executions" && item.options.triggerTurn === false)).toBe(true);
    await x.command("marimo", "unwatch");
    expect(x.notes.at(-1)?.[0]).toContain("/marimo unwatch <execution id>");
  } finally {
    await x.fire("session_shutdown");
    watch.mockRestore(); status.mockRestore(); unsubscribe.mockRestore();
  }
});

test("execution message renderers improve legacy history without starting or notifying execution", async () => {
  const x = setup();
  const start = vi.spyOn(ExecutionHost.prototype, "start");
  const watch = vi.spyOn(ExecutionSession.prototype, "watch");
  const id = "legacy-execution-id";
  const content = `${id}: succeeded\n\n${id}: Long demo · succeeded\n/w/coffee.py\nstdout:\nretained legacy output`;
  const message = { role: "custom", customType: "pi-marimo-completion", content, display: true, details: { version: 1, ids: [`pi-marimo-execution:${id}`], executions: [{ id, target: { path: "/w/coffee.py", canonicalPath: "/w/coffee.py", url: SERVER, sessionId: "legacy-session" }, state: "succeeded", errors: [], blocked: [] }] } };
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  try {
    expect([...x.messageRenderers.keys()]).toEqual(expect.arrayContaining(["pi-marimo-completion", "pi-marimo-executions"]));
    const renderer = x.messageRenderers.get("pi-marimo-completion")!;
    const collapsed = renderer(message, { expanded: false, outputPad: 0 }, theme).render(120).join("\n");
    expect(collapsed).toContain("coffee.py");
    expect(collapsed).toContain("Long demo");
    expect(collapsed).not.toContain("retained legacy output");
    const expanded = renderer(message, { expanded: true, outputPad: 0 }, theme).render(120).join("\n");
    expect(expanded).toContain("retained legacy output");
    expect(expanded).toContain(id);
    expect(message.content).toBe(content);
    expect(start).not.toHaveBeenCalled(); expect(watch).not.toHaveBeenCalled();
    expect(x.of("message")).toEqual([]);
    expect(server.feeds).toEqual([]);
  } finally { await x.fire("session_shutdown"); start.mockRestore(); watch.mockRestore(); }
});

test("session shutdown retains an external headless consumer required by native background work", async () => {
  const sockets: Array<{ closed: boolean }> = [];
  class Socket {
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    closed = false;
    constructor(_url: string) { sockets.push(this); queueMicrotask(() => this.onmessage?.({ data: '{"op":"kernel-ready","data":{}}' })); }
    close() { this.closed = true; this.onclose?.({}); }
  }
  vi.stubGlobal("WebSocket", Socket);
  const needed = vi.spyOn(ExecutionHost.prototype, "needsKernel").mockReturnValue(true);
  const x = setup();
  try {
    await x.fire("session_start");
    await ownHeadlessSessions().attach(SERVER, `${CWD}/nb.py`);
    await x.fire("session_shutdown");
    expect(needed).toHaveBeenCalledWith(SERVER);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.closed).toBe(false);
    expect(ownHeadlessSessions().onMessage).toBeUndefined();
  } finally {
    needed.mockRestore(); ownHeadlessSessions().closeAll(); vi.unstubAllGlobals();
    await x.fire("session_shutdown");
  }
});

test("a run a waking pi-bg job drives: held in herdr, reported as outside work, tasks annotated, no second notice", async () => {
  const x = setup();
  await startRun(x);
  expect(x.of("bg:external")[0]).toEqual({ id: "marimo:nb.py", label: "nb.py: Slow model fit", state: "running" });
  expect(x.of("herdr:token").at(-1)).toEqual({ key: "marimo", value: "nb.py: Slow model fit" });
  const notes = x.of("bg:annotate");
  // The job keeps the notebook busy: its notebook row stands for it. The server's row stands for it too.
  expect(notes).toContainEqual({ task: "j1", by: "pi-marimo", detail: "nb.py: running Slow model fit · 1 queued", wait: ["marimo:nb.py"], represented: true });
  expect(notes).toContainEqual({ task: "s1", by: "pi-marimo", detail: "nb.py: running Slow model fit · 1 queued", wait: ["marimo:nb.py"], represented: true });
  const count = notes.length;
  // Unchanged state sends nothing new.
  x.pi.events.emit("bg:tasks", { tasks: [job("running"), serverTask] });
  expect(x.of("bg:annotate")).toHaveLength(count);

  server.feeds.at(-1)!(rest);
  await until(() => x.of("bg:external").some((d) => d.state !== "running"));
  expect(x.of("bg:external").at(-1)).toMatchObject({ id: "marimo:nb.py", state: "failed", summary: expect.stringMatching(/1 error/u) });
  await until(() => x.of("herdr:token").at(-1)?.value === undefined);
  // The job's wake-up reports the end: herdr gets no "finished" notification.
  expect(x.of("herdr:notify")).toEqual([]);
  await until(() => x.of("bg:annotate").some((d) => d.task === "s1" && /idle/u.test(d.detail ?? "")));
  expect(x.of("bg:annotate").at(-1)).toMatchObject({ detail: "nb.py: idle · 1 error" });
  await x.fire("session_shutdown");
});

test("stopping a job that drives a run interrupts the kernel it was running cells in", async () => {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(url);
    return { ok: true, status: 200, text: async () => '<html data-token="tok123">' };
  });
  const x = setup();
  await startRun(x);
  // Another task stopping touches nothing.
  x.pi.events.emit("bg:killed", { id: "s1" });
  x.pi.events.emit("bg:killed", { id: "j1" });
  await until(() => calls.some((u) => u.endsWith("/api/kernel/interrupt")));
  expect(calls.filter((u) => u.endsWith("/api/kernel/interrupt"))).toHaveLength(1);
  await x.fire("session_shutdown");
  vi.unstubAllGlobals();
});

test("a stopped covering job brings the notice back", async () => {
  const x = setup();
  await startRun(x);
  x.pi.events.emit("bg:tasks", { tasks: [job("killed"), serverTask] });
  // The job ended: its annotation is dropped, the server's stays.
  server.feeds.at(-1)!(rest);
  await until(() => x.of("herdr:notify").length > 0);
  expect(x.of("herdr:notify")[0]).toMatchObject({ title: "nb.py finished", sound: "done" });
  await x.fire("session_shutdown");
});

test("the notebooks as background work: a source for the hosts, its own pill alone, a full-screen view with interrupt", async () => {
  const calls: Array<[string, any]> = [];
  vi.stubGlobal("fetch", async (url: string, init?: any) => {
    calls.push([url, init]);
    return { ok: true, status: 200, text: async () => '<html data-token="tok123">' };
  });
  const x = setup();
  await startRun(x);
  // Offered to hosts.
  const section = x.of("activity:section")[0]?.section;
  expect(section).toMatchObject({ id: "marimo", title: "notebooks", noun: "notebook" });
  const entries = section.entries(Date.now());
  expect(entries).toEqual([expect.objectContaining({ key: JSON.stringify([SERVER, `${CWD}/nb.py`]), label: "nb.py", status: "running", detail: "running Slow model fit · 1 queued · bg fit · server s1" })]);
  // Alone, its own pill; hosted (by pi-bg, then pi-subagents too), none; the last host leaving brings it back.
  await until(() => /○ nb\.py:2799 · running Data loading › Slow model fit/u.test(x.pillText() ?? ""));
  section.setHosted(true, "pi-bg");
  expect([...x.widgets.keys()].filter((k) => k !== "pi-marimo-tui").length).toBe(0);
  section.setHosted(true);
  section.setHosted(false, "pi-bg");
  expect([...x.widgets.keys()].filter((k) => k !== "pi-marimo-tui").length).toBe(0);
  x.pi.events.emit("activity:gone", { id: "subagents" });
  await until(() => /○ nb\.py/u.test(x.pillText() ?? ""));
  // The rows are the pill's: a host draws them and opens a row with the section's open(key).
  expect(section.pill(Date.now())).toMatchObject({ label: "", rows: [{ key: entries[0].key, label: "nb.py", status: "running" }] });
  // In the TUI the notebooks are rows under the prompt, not footer lines.
  expect([...x.statuses].filter(([k, v]) => v !== undefined && k.startsWith("marimo") && k !== "marimo-lens")).toEqual([]);
  // The view: the outline, the running cell, and x twice interrupts the kernel.
  await section.open(entries[0].key, x.ui);
  const view = x.customs.at(-1)?.view;
  expect(x.customs.at(-1)?.options).toMatchObject({ overlay: true, overlayOptions: { width: "100%" } });
  expect(view.actions.syntax).toBeDefined();
  expect(view.actions.diagrams).toBeDefined();
  const syntaxDisposed = vi.spyOn(view.actions.syntax, "dispose");
  const diagramsDisposed = vi.spyOn(view.actions.diagrams, "dispose");
  const screen = view.render(100).join("\n");
  expect(screen).toMatch(/◀ esc · Notebook nb\.py/u);
  expect(screen).toMatch(/Data loading[\s\S]*Slow model fit[\s\S]*▌ {2}[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] [●│├┌└ ] y /u);
  expect(screen).not.toContain("lEQa");
  view.handleInput("x");
  expect(view.render(100).join("\n")).toMatch(/x again to interrupt/u);
  view.handleInput("x");
  await until(() => calls.some(([u]) => u.endsWith("/api/kernel/interrupt")));
  const post = calls.find(([u]) => u.endsWith("/api/kernel/interrupt"))?.[1];
  expect(post.headers).toMatchObject({ "Marimo-Session-Id": "s1", "Marimo-Server-Token": "tok123" });
  view.dispose();
  // The run ends with an error: its row reads failed until the user's next message.
  server.feeds.at(-1)!(rest);
  await until(() => /nb\.py.*✗/u.test(x.pillText() ?? ""));
  expect(section.entries(Date.now())[0]).toMatchObject({ status: "failed", stats: expect.stringMatching(/^ran \d+s · 1 error/u) });
  await x.fire("input", { source: "interactive" });
  await until(() => !/✗/u.test(x.pillText() ?? ""));
  // Idle, nothing failed: the row stays, to select and open the notebook.
  expect(x.pillText()).toMatch(/○ nb\.py:2799 · 1 error: Slow model fit/u);
  expect(section.entries(Date.now())[0]).toMatchObject({ status: "done" });
  await x.fire("session_shutdown");
  expect(syntaxDisposed).toHaveBeenCalledOnce();
  expect(diagramsDisposed).toHaveBeenCalledOnce();
  expect(x.of("activity:gone")).toEqual([{ id: "subagents" }, { id: "marimo" }]);
  const offered = x.of("activity:section").length;
  x.pi.events.emit("activity:host", {});
  expect(x.of("activity:section")).toHaveLength(offered);
  vi.unstubAllGlobals();
});

test("session scope: a notebook open under the cwd gets no footer until this session works in it, and stays after resuming", async () => {
  const x = setup([], "rpc");
  await x.fire("session_start");
  await until(() => server.feeds.length > 0);
  server.feeds.at(-1)!(untilRunning);
  await until(() => x.of("bg:external").some((d) => d.state === "running"));
  // Another session's notebook: no footer, only a mention in the turn's context.
  expect(x.statuses.get("marimo")).toBeUndefined();
  const msg = await x.prompt();
  expect(msg?.display).toBe(false);
  expect(x.handlers.get("context")).toBeUndefined();
  expect(msg?.content).toMatch(/Other marimo notebooks open under this directory, not used in this session.*\/w\/nb\.py/u);

  // The agent works in it: footer, and saved with the session.
  await x.fire("tool_call", { input: { command: pair } });
  await until(() => /nb\.py/u.test(x.statuses.get("marimo") ?? ""));
  expect(x.entries).toContainEqual({ type: "custom", customType: "pi-marimo", data: { engaged: ["/w/nb.py"] } });
  await x.fire("session_shutdown");

  // Resumed: shown without another touch.
  const y = setup(x.entries, "rpc");
  await y.fire("session_start");
  await until(() => server.feeds.length > 1);
  server.feeds.at(-1)!(untilRunning);
  await until(() => /nb\.py/u.test(y.statuses.get("marimo") ?? ""));
  await y.fire("session_shutdown");
});

test("several notebooks at once: a footer line each, in file order, recent ones in full in context, ambiguous calls flagged", async () => {
  server.sessions = { s1: { path: `${CWD}/nb.py` }, s2: { path: `${CWD}/prep.py` } };
  const x = setup([], "rpc");
  await x.fire("session_start");
  await until(() => server.feeds.length === 2);
  for (const feed of server.feeds) feed(untilRunning);
  // The agent works in prep.py last, so it is current, but the lines stay in file order.
  await x.fire("tool_call", { input: { command: pair } });
  await new Promise((r) => setTimeout(r, 5));
  await x.fire("tool_call", { input: { command: pair.replace("nb.py", "prep.py") } });
  await until(() => /prep\.py/u.test(x.statuses.get("marimo-2") ?? ""));
  expect(x.statuses.get("marimo")).toMatch(/^marimo: nb\.py · :2799 · running Data loading › Slow model fit \(\w+\) · 1 queued$/u);
  expect(x.statuses.get("marimo-2")).toMatch(/^marimo: prep\.py · :2799 · running /u);
  const block = (await x.prompt())?.content ?? "";
  expect(block).toMatch(/=== \/w\/prep\.py \(current;[\s\S]*=== \/w\/nb\.py \(also followed;/u);
  expect(block).toContain("each is shown in full");
  // Both list their code cells, not just the ones that need attention.
  expect(block.match(/ {2}Hbol: defines mo, time\n/gu)).toHaveLength(2);
  expect(block).toContain(`marimo-pair: --url ${SERVER} --file /w/nb.py`);

  // A call naming only the server could mean either: its result says so, with each notebook's flags,
  // and a codemode script's nested call gets the note on the script's result.
  const [toolResult] = x.handlers.get("tool_result")!;
  const vague = `bash .agents/skills/marimo-pair/scripts/execute-code.sh --url ${SERVER} - <<'PY'\nx\nPY`;
  await x.fire("tool_call", { toolCallId: "t1", input: { command: vague } });
  const result = (await toolResult!({ toolCallId: "t1", content: [{ type: "text", text: "ok" }] }, undefined)) as { content: Array<{ text: string }> };
  expect(result.content[0]!.text).toBe("ok");
  expect(result.content[1]!.text).toMatch(/could mean any of 2 followed notebooks[\s\S]*nb\.py: --url http:\/\/127\.0\.0\.1:2799 --file \/w\/nb\.py\n {2}prep\.py: /u);
  await x.fire("tool_call", { toolCallId: "c1/1", parentToolCallId: "c1", input: { command: vague } });
  expect(await toolResult!({ toolCallId: "c1/1", content: [] }, undefined)).toBeUndefined();
  expect((await toolResult!({ toolCallId: "c1", content: [] }, undefined) as { content: unknown[] }).content).toHaveLength(1);
  // A clear call gets nothing.
  await x.fire("tool_call", { toolCallId: "t2", input: { command: pair } });
  expect(await toolResult!({ toolCallId: "t2", content: [] }, undefined)).toBeUndefined();

  // After three prompts without work in prep.py, it drops to an outline; nb.py, worked in just now, stays in full.
  let later: any;
  for (let i = 0; i < 3; i++) later = await x.prompt() ?? later;
  const frame = later?.details?.context?.frame;
  expect(frame.notebooks[0].lines.join("\n")).toMatch(/=== \/w\/nb\.py \(current;/u);
  expect(frame.notebooks.flatMap((block: any) => block.lines).filter((line: string) => line === "  Hbol: defines mo, time")).toHaveLength(1);
  expect(frame.header.join("\n")).toContain("the others are outlines");
  await x.fire("session_shutdown");
  expect(x.statuses.get("marimo")).toBeUndefined();
  expect(x.statuses.get("marimo-2")).toBeUndefined();
});

async function followedNotebook(x: ReturnType<typeof setup>) {
  await x.fire("session_start");
  await until(() => server.feeds.length > 0);
  server.feeds.at(-1)!(untilRunning + rest);
  const section = x.of("activity:section")[0]?.section;
  await section.open(section.entries(Date.now())[0].key, x.ui);
  const view = x.customs.at(-1).view;
  return { view, f: view.actions.followed()[0] };
}

test("marimo_chart hands the agent the picture, and show: false keeps the transcript clean", async () => {
  const x = setup();
  let view: any;
  try {
    const nb = await followedNotebook(x);
    view = nb.view;
    const cell = nb.f.notebook.cells.get("Hbol")!;
    const png = (n: number) => ({ kind: "image" as const, text: "[image]", image: { mime: "image/png" as const, data: `iVBORw0KGgo${n}=` } });
    cell.output = png(0);
    const chart = x.tools.get("marimo_chart");
    const before = x.entries.length;
    const looked = await chart.execute("c1", { cell: "Hbol", show: false });
    expect(looked.content[0].text).toMatch(/^Looked at .* \(not shown to the user\)\. Its picture follows\.$/u);
    expect(looked.content[1]).toEqual({ type: "image", data: "iVBORw0KGgo0=", mimeType: "image/png" });
    expect(x.entries.length).toBe(before);
    const shown = await chart.execute("c2", { cell: "Hbol" });
    expect(shown.content[0].text).toMatch(/^Showed .* in the transcript as a picture\. Its picture follows\.$/u);
    expect(x.entries.length).toBe(before + 1);
    cell.output = { kind: "text", text: "", blocks: [0, 1, 2, 3, 4].map((n) => ({ id: `b${n}`, output: png(n) })) };
    const many = await chart.execute("c3", { cell: "Hbol", show: false });
    expect(many.content.filter((c: { type: string }) => c.type === "image")).toHaveLength(4);
    expect(many.content[0].text).toContain("(the first 4 of 5)");
    cell.output = { kind: "text", text: "42" };
    expect((await chart.execute("c4", { cell: "Hbol", show: false })).content).toHaveLength(1);
  } finally { view?.dispose(); await x.fire("session_shutdown"); }
});

test("a notebook call's result says which cells the agent changed and has not run, once", async () => {
  const x = setup();
  let view: any;
  try {
    const nb = await followedNotebook(x);
    view = nb.view;
    await x.fire("before_agent_start");
    await x.fire("tool_call", { toolCallId: "u1", input: { command: pair } });
    nb.f.notebook.agentChanges.set("Hbol", { kind: "edited", before: "", at: Date.now() });
    nb.f.notebook.cells.get("Hbol")!.lastRunCode = "old";
    const [toolResult] = x.handlers.get("tool_result")!;
    const call = { toolName: "bash", input: { command: pair }, content: [{ type: "text", text: "ok" }] };
    const first = (await toolResult!({ toolCallId: "u1", ...call }, undefined)) as { content: Array<{ text: string }> };
    expect(first.content.at(-1)!.text).toMatch(/1 cell you changed has not run since: .*Run it with ctx\.run_cell/u);
    await x.fire("tool_call", { toolCallId: "u2", input: { command: pair } });
    expect(await toolResult!({ toolCallId: "u2", ...call }, undefined)).toBeUndefined();
  } finally { view?.dispose(); await x.fire("session_shutdown"); }
});

test("the first bash pair call is told about marimo_execute, only when it is active", async () => {
  for (const [active, hinted] of [[["bash", "marimo_execute"], true], [["bash"], false]] as const) {
    const x = setup();
    (x.pi as any).getActiveTools = () => active;
    try {
      await x.fire("session_start");
      const [toolResult] = x.handlers.get("tool_result")!;
      const call = { toolName: "bash", input: { command: pair }, content: [{ type: "text", text: "ok" }] };
      const first = (await toolResult!({ toolCallId: "h1", ...call }, undefined)) as { content: Array<{ text: string }> } | undefined;
      expect(first?.content.some((c) => c.text.includes("Use them instead of execute-code.sh")) ?? false).toBe(hinted);
      expect(await toolResult!({ toolCallId: "h2", ...call }, undefined)).toBeUndefined();
    } finally { await x.fire("session_shutdown"); }
  }
});

test.each([[["bash", "marimo_execute"], true], [["bash"], false]] as const)("a bash pair call at a followed notebook is sent to marimo_execute, only when it is active (%j)", async (active, blocked) => {
  {
    const x = setup();
    (x.pi as any).getActiveTools = () => active;
    let view: any;
    try {
      const nb = await followedNotebook(x);
      view = nb.view;
      const [toolCall] = x.handlers.get("tool_call")!;
      const out = (await toolCall!({ toolCallId: "b1", toolName: "bash", input: { command: pair } }, undefined)) as { block?: boolean; reason?: string } | undefined;
      expect(out?.block ?? false).toBe(blocked);
      if (blocked) expect(out!.reason).toMatch(/marimo_execute with notebook "nb\.py"/u);
      const other = `bash .agents/skills/marimo-pair/scripts/execute-code.sh --url http://localhost:9999 - <<'PY'\n1\nPY`;
      expect(await toolCall!({ toolCallId: "b2", toolName: "bash", input: { command: other } }, undefined)).toBeUndefined();
    } finally { view?.dispose(); await x.fire("session_shutdown"); }
  }
});

test("agent target signals only actual clear legacy dispatches and isolates listeners", async () => {
  const x = setup();
  let view: any;
  try {
    const nb = await followedNotebook(x); view = nb.view;
    const a = view.actions;
    expect(a.followNotebooks).toBe("docked");
    expect(a.notebookStates).toBeInstanceOf(Map);
    expect(a.agentTarget()).toBeUndefined();
    const seen: number[] = [];
    const off = a.onAgentTarget(() => seen.push(a.agentTarget().seq));
    a.onAgentTarget(() => { throw new Error("view failure"); });
    await x.fire("tool_call", { toolName: "codemode", input: { command: pair } });
    await x.fire("tool_call", { toolName: "other", input: { command: pair } });
    await x.fire("tool_call", { toolName: "bash", input: { command: "execute-code.sh --url $SERVER" } });
    expect(a.agentTarget()).toBeUndefined();
    const flatPair = `execute-code.sh --url ${SERVER} --file /w/nb.py --code 'print(1)'`;
    await x.fire("tool_call", { toolName: "bg_run", input: { command: flatPair } });
    expect(a.agentTarget()).toEqual({ seq: 1, key: expect.any(String) });
    await x.fire("tool_call", { toolName: "bash", input: { command: flatPair } });
    expect(a.agentTarget().seq).toBe(2);
    expect(seen).toEqual([1, 2]);
    off();
    (x.pi as any).getActiveTools = () => ["bash", "marimo_execute"];
    await x.fire("tool_call", { toolName: "bash", input: { command: pair } });
    expect(a.agentTarget().seq).toBe(2);
    a.notebookStates.set("example", {});
    await x.fire("session_shutdown");
    expect(a.agentTarget()).toBeUndefined();
    expect(a.notebookStates.size).toBe(0);
  } finally { view?.dispose(); await x.fire("session_shutdown"); }
});

class NativeChild extends EventEmitter {
  pid = 123;
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough();
  kill = vi.fn(() => true);
  finish() { this.emit("close", 0, null); }
}

test.each(["approval", "acquire", "immediately before spawn"])("cell apply rejects a live target replaced during %s, before the execution snapshot refreshes", async phase => {
  const x = setup();
  const original = MarimoWatcher.prototype.followed;
  let replacement: Followed | undefined;
  const followed = vi.spyOn(MarimoWatcher.prototype, "followed").mockImplementation(function (this: MarimoWatcher) {
    return replacement ? [replacement] : original.call(this);
  });
  const entered = Promise.withResolvers<void>();
  const approve = Promise.withResolvers<void>();
  const spawn = vi.fn((_command, args: string[]) => {
    const child = new NativeChild();
    queueMicrotask(() => {
      child.stdout.write(args.includes("--help") ? "--url --session --code-file --stream" : "Help on package marimo._code_mode:\n    get_context(\n");
      child.finish();
    });
    return child as unknown as ChildProcess;
  });
  let replace: () => void;
  let checkAtSpawn = false;
  const host = new ExecutionHost({
    spawn,
    observerFactory: () => {
      if (checkAtSpawn) replace();
      return { start() {}, stop() {}, snapshot: () => ({ connection: "connected" as const }) };
    },
  });
  executionBoundary.host = host;
  let view: any;
  try {
    const nb = await followedNotebook(x); view = nb.view;
    await x.fire("before_agent_start");
    replace = () => {
      const f = nb.f as Followed;
      if (phase === "approval") replacement = { ...f, attachment: { ...f.attachment, sessionId: "new-consumer" } };
      else if (phase === "acquire") replacement = { ...f, attachment: { ...f.attachment, pairSessionId: "new-pair-id" } };
      else {
        const notebook = new NotebookState();
        notebook.ready = true;
        replacement = { ...f, notebook };
      }
    };
    const id = "cell-apply";
    const registered = x.tools.get("marimo_execute");
    const native = {
      ...registered,
      execute(callId: string, params: ExecuteParams, signal?: AbortSignal) {
        const result = registered.execute(callId, params, signal);
        // Native execute has suspended at acquireTarget.
        if (phase === "acquire" && params.code !== CODE_MODE_HELP) replace();
        return result;
      },
    };
    const beforeToolCall: ToolCallHooks["beforeToolCall"] = async ({ args }) => {
      if ((args as ExecuteParams).code === CODE_MODE_HELP) return;
      checkAtSpawn = phase === "immediately before spawn";
      if (phase !== "approval") return;
      entered.resolve();
      await approve.promise;
    };
    let calls = 0;
    const ctx = {
      ...x.ctx,
      executeTool: (name: string, args: Record<string, unknown>) => runToolCall({ type: "toolCall", id: `${id}/${++calls}`, name, arguments: args }, {
        tools: [native], context: { messages: [] }, assistantMessage: {} as Parameters<typeof runToolCall>[1]["assistantMessage"], beforeToolCall,
      }),
    };
    const cell = nb.f.notebook.cells.get("Hbol");
    const pending = x.tools.get("marimo_cells").execute(id, {
      action: "apply", notebook: "nb.py", changes: [{ kind: "edit", cell: cell.id, expectedHash: sourceHash(cell.code), code: "x = 1" }],
    }, undefined, undefined, ctx);
    if (phase === "approval") {
      await Promise.race([entered.promise, pending]);
      replace();
      approve.resolve();
    }
    const result = await pending;
    expect(calls).toBe(2);
    expect(replacement).toBeDefined();
    expect(result.content[0].text).toContain("Notebook changes not submitted.");
    // Only the CLI capability probe and the required help call should spawn.
    expect(spawn.mock.calls.map(([, args]) => args.includes("--help"))).toEqual([true, false]);
  } finally {
    approve.resolve();
    followed.mockRestore();
    view?.dispose(); await x.fire("session_shutdown"); host.dispose(); executionBoundary.host = undefined;
  }
});

test("native dispatch checks the live watcher when the ready document outlives its cached attachment", async () => {
  const x = setup();
  const original = MarimoWatcher.prototype.followed;
  let current: Followed | undefined;
  const followed = vi.spyOn(MarimoWatcher.prototype, "followed").mockImplementation(function (this: MarimoWatcher) {
    return current ? [current] : original.call(this);
  });
  const update = vi.spyOn(ExecutionSession.prototype, "update");
  const probe = Promise.withResolvers<NativeChild>();
  const spawn = vi.fn((_command, args: string[]) => {
    const child = new NativeChild();
    if (args.includes("--help")) probe.resolve(child);
    else queueMicrotask(() => child.finish());
    return child as unknown as ChildProcess;
  });
  const host = new ExecutionHost({ spawn, observerFactory: () => ({ start() {}, stop() {}, snapshot: () => ({ connection: "connected" }) }) });
  executionBoundary.host = host;
  let view: any;
  try {
    const nb = await followedNotebook(x); view = nb.view;
    const f: Followed = nb.f;
    const before = { ...f, attachment: { ...f.attachment, pairSessionId: "sess-a" } };
    current = before;
    await x.fire("before_agent_start");
    const pending = x.tools.get("marimo_execute").execute("plain-native", { code: "must_not_run", notebook: "nb.py", yield_ms: 1000 });
    const child = await Promise.race([probe.promise, pending.then(() => { throw new Error("Exited before the CLI probe"); })]);
    current = { ...before, attachment: { ...before.attachment, pairSessionId: "sess-b" } };
    expect(update.mock.calls.at(-1)?.[0][0]).toBe(before);
    expect(current.notebook).toBe(before.notebook);
    expect(current.notebook.ready).toBe(true);
    child.stdout.write("--url --session --code-file --stream");
    child.finish();
    expect((await pending).details).toMatchObject({ state: "failed", summary: expect.stringContaining("Nothing was submitted") });
    expect(spawn.mock.calls.map(([, args]) => args.includes("--help"))).toEqual([true]);
  } finally {
    update.mockRestore(); followed.mockRestore();
    view?.dispose(); await x.fire("session_shutdown"); host.dispose(); executionBoundary.host = undefined;
  }
});

test("native dispatch ignores shell lookalikes but still engages, publishes and reports unrun changes", async () => {
  const children: NativeChild[] = [];
  const host = new ExecutionHost({
    spawn: (_command, args) => {
      const child = new NativeChild();
      if (args.includes("--help")) queueMicrotask(() => { child.stdout.write("--url --session --code-file --stream"); child.finish(); });
      else children.push(child);
      return child as unknown as ChildProcess;
    },
    observerFactory: () => ({ start() {}, stop() {}, snapshot: () => ({ connection: "connected" as const }) }),
  });
  executionBoundary.host = host;
  const x = setup();
  let view: any;
  const tool = (name: string, params: object) => x.tools.get(name).execute("call", params, undefined, undefined, x.ctx);
  try {
    const nb = await followedNotebook(x); view = nb.view;
    const a = view.actions;
    await x.fire("before_agent_start");
    const params = { notebook: "nb.py", code: `# execute-code.sh --url ${SERVER} --file nb.py \nprint(1)`, yield_ms: 0 };
    const toJSON = vi.fn(() => params);
    const input = { ...params, toJSON };
    for (const toolName of ["marimo_cells", "marimo_execute"]) {
      await x.fire("tool_call", { toolName, toolCallId: "call", input });
    }
    expect(toJSON).not.toHaveBeenCalled();
    expect(a.followed()[0].engaged).toBe(false);
    const { notebookKey } = await import("../src/ui/identity.js");
    const seen: unknown[] = [];
    a.onAgentTarget(() => seen.push(a.agentTarget()));
    a.onAgentTarget(() => { throw new Error("broken view"); });
    await expect(tool("marimo_execute", { notebook: "missing.py", code: "1", yield_ms: 0 })).rejects.toThrow();
    // A running document cell rejects dispatch before the host accepts it.
    server.feeds.at(-1)!(untilRunning);
    await expect(tool("marimo_execute", { notebook: "nb.py", code: "1", yield_ms: 0 })).rejects.toThrow(/busy/u);
    expect(a.agentTarget()).toBeUndefined();
    server.feeds.at(-1)!(rest);
    await tool("marimo_watch", { notebook: "nb.py" });
    await tool("marimo_execution", { action: "status" });
    expect(a.agentTarget()).toBeUndefined();
    const first = await tool("marimo_execute", params);
    expect(first.details.state).toBe("running");
    expect(a.followed()[0].engaged).toBe(true);
    expect(a.agentTarget()).toEqual({ seq: 1, key: notebookKey(nb.f) });
    nb.f.notebook.agentChanges.set("Hbol", { kind: "edited", before: "", at: Date.now() });
    nb.f.notebook.cells.get("Hbol")!.lastRunCode = "old";
    const [toolResult] = x.handlers.get("tool_result")!;
    const content = [{ type: "text", text: "native output" }];
    expect(await toolResult!({ toolName: "marimo_cells", toolCallId: "cells", input, content }, undefined)).toBeUndefined();
    const feedback = await toolResult!({ toolName: "marimo_execute", toolCallId: "call", input, content }, undefined);
    expect(feedback).toMatchObject({ content: [...content, { type: "text", text: expect.stringContaining("1 cell you changed has not run") }] });
    for (const [root, run] of [["save", []], ["selected", ["Hbol"]]] as const) {
      const cell = nb.f.notebook.cells.get("Hbol")!;
      cell.code += " "; // A new unrun source state must be reported once per operation.
      const cellInput = { action: "apply", changes: [], run };
      await x.fire("tool_call", { toolName: "marimo_cells", toolCallId: root, input: cellInput });
      expect(await toolResult!({ toolName: "marimo_execute", toolCallId: `${root}/native`, input, content }, undefined)).toBeUndefined();
      const result = await toolResult!({ toolName: "marimo_cells", toolCallId: root, input: cellInput, content }, undefined);
      const note = result!.content[1]!.text;
      expect(note).toContain("1 cell you changed has not run");
      expect(note).toContain("old output (or none)");
      expect(note).not.toMatch(/ctx\.run_cell|Run it|Run them/u);
    }
    expect(toJSON).not.toHaveBeenCalled();
    await until(() => children.length === 1);
    children[0]!.finish();
    await until(() => host.get(first.details.owner, first.details.id).state === "succeeded");
    await tool("marimo_execution", { action: "status" });
    expect(a.agentTarget().seq).toBe(1);
    await tool("marimo_execute", { notebook: "nb.py", code: "print(2)", yield_ms: 0 });
    expect(a.agentTarget()).toEqual({ seq: 2, key: notebookKey(nb.f) });
    expect(seen).toEqual([{ seq: 1, key: notebookKey(nb.f) }, { seq: 2, key: notebookKey(nb.f) }]);
  } finally {
    view?.dispose(); await x.fire("session_shutdown"); host.dispose(); executionBoundary.host = undefined;
  }
});

test("dock and fullscreen factories share the target signal and notebook memory", async () => {
  const x = setup([], "tui", true);
  let view: any;
  try {
    const nb = await followedNotebook(x); view = nb.view;
    await x.fire("tool_call", { input: { command: pair } });
    const claim = vi.fn();
    x.pi.events.emit("pi-plugins.side-panel-toggle.v1", { claim });
    const dock = x.tui.layoutRoot.panel?.view;
    expect(dock).toBeDefined();
    const full = view.actions, side = dock.actions;
    expect(side.agentTarget()).toEqual(full.agentTarget());
    expect(side.notebookStates).toBe(full.notebookStates);
    const fullSeen = vi.fn(), dockSeen = vi.fn();
    const offFull = full.onAgentTarget(fullSeen), offDock = side.onAgentTarget(dockSeen);
    await x.fire("tool_call", { toolName: "bg_run", input: { command: `execute-code.sh --url ${SERVER} --file nb.py --code '1'` } });
    expect(side.agentTarget()).toEqual(full.agentTarget());
    expect(fullSeen).toHaveBeenCalledOnce(); expect(dockSeen).toHaveBeenCalledOnce();
    full.notebookStates.set("shared", { cursor: "example" });
    expect(side.notebookStates.get("shared")).toEqual({ cursor: "example" });
    offFull();
    await x.fire("tool_call", { toolName: "bg_run", input: { command: `execute-code.sh --url ${SERVER} --file nb.py --code '2'` } });
    expect(fullSeen).toHaveBeenCalledOnce(); expect(dockSeen).toHaveBeenCalledTimes(2);
    expect(side.agentTarget()).toEqual(full.agentTarget());
    offDock();
  } finally { view?.dispose(); await x.fire("session_shutdown"); }
});

test("invalid notebook follow config falls back when view options are built", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pi-marimo-follow-"));
  mkdirSync(join(dir, "agent"));
  writeFileSync(join(dir, "agent", "marimo.json"), JSON.stringify({ view: { followNotebooks: "invalid" } }));
  const agent = process.env.PI_CODING_AGENT_DIR, xdg = process.env.XDG_CONFIG_HOME;
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  process.env.XDG_CONFIG_HOME = join(dir, "xdg");
  const x = setup();
  let view: any;
  try {
    const nb = await followedNotebook(x); view = nb.view;
    expect(view.actions.followNotebooks).toBe("docked");
  } finally {
    view?.dispose(); await x.fire("session_shutdown");
    if (agent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = agent;
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = xdg;
  }
});

test("legacy batches select their last clear target without promoting ambiguous calls", async () => {
  server.sessions = { s1: { path: "/w/nb.py" }, s2: { path: "/w/other.py" } };
  const x = setup();
  let view: any;
  try {
    await x.fire("session_start");
    await until(() => server.feeds.length === 2);
    for (const feed of server.feeds) feed(untilRunning + rest);
    const section = x.of("activity:section")[0]?.section;
    await section.open(section.entries(Date.now())[0].key, x.ui);
    view = x.customs.at(-1).view;
    const a = view.actions;
    await x.fire("tool_call", { toolName: "bg_run", input: { command: `execute-code.sh --url ${SERVER}` } });
    expect(a.agentTarget()).toBeUndefined();
    const command = `execute-code.sh --url ${SERVER} --file nb.py; execute-code.sh --url ${SERVER}; execute-code.sh --url ${SERVER} --file other.py; execute-code.sh --url $SERVER`;
    await x.fire("tool_call", { toolName: "bg_run", input: { command } });
    const other = a.followed().find((f: any) => f.attachment.path === "/w/other.py");
    const { notebookKey } = await import("../src/ui/identity.js");
    expect(a.agentTarget()).toEqual({ seq: 1, key: notebookKey(other) });
    const aCommand = `execute-code.sh --url ${SERVER} --file nb.py --code 'print("execute-code.sh --url ${SERVER} --file other.py")'`;
    await x.fire("tool_call", { toolName: "bg_run", input: { command: aCommand } });
    const nb = a.followed().find((f: any) => f.attachment.path === "/w/nb.py");
    expect(a.agentTarget()).toEqual({ seq: 2, key: notebookKey(nb) });
    for (const example of [`echo 'execute-code.sh --url ${SERVER} --file other.py'`, `# execute-code.sh --url ${SERVER} --file other.py`, `execute-code.sh --url ${SERVER} --file other.py > out`]) {
      await x.fire("tool_call", { toolName: "bg_run", input: { command: example } });
      expect(a.agentTarget().seq).toBe(2);
    }
  } finally { view?.dispose(); await x.fire("session_shutdown"); }
});

test("a bash pair call's result loses the scratch Lens html", async () => {
  const x = setup();
  try {
    await x.fire("session_start");
    const [toolResult] = x.handlers.get("tool_result")!;
    const lens = "<div style='display: flex;gap: 0.5rem'><marimo-ui-element object-id='__scratch__-0'><marimo-anywidget data-label='null'></marimo-anywidget></marimo-ui-element></div>";
    const out = (await toolResult!({ toolCallId: "s1", toolName: "bash", input: { command: pair }, content: [{ type: "text", text: `42\n\n${lens}\n` }] }, undefined)) as { content: Array<{ text: string }> };
    expect(out.content[0]!.text).toBe("42\n");
  } finally { await x.fire("session_shutdown"); }
});

test("/marimo names its subcommands when given one it does not know", async () => {
  const x = setup([], "rpc");
  await x.fire("session_start");
  await x.command("marimo", "bogus thing");
  expect(x.notes.at(-1)).toEqual([expect.stringMatching(/^marimo: unknown subcommand "bogus"\. Use one of: view, .*inspect, or \/marimo alone to pick notebooks\.$/u), "warning"]);
  await x.fire("session_shutdown");
});

test("marimo.json context: false keeps the notebooks out of the model's context", async () => {
  const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pi-marimo-wiring-"));
  mkdirSync(join(dir, "agent"));
  writeFileSync(join(dir, "agent", "marimo.json"), JSON.stringify({ context: false }));
  const saved = { agent: process.env.PI_CODING_AGENT_DIR, xdg: process.env.XDG_CONFIG_HOME };
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  process.env.XDG_CONFIG_HOME = join(dir, "xdg");
  try {
    const x = setup([], "rpc");
    await x.fire("session_start");
    await until(() => server.feeds.length > 0);
    server.feeds.at(-1)!(untilRunning);
    await x.fire("tool_call", { input: { command: pair } });
    expect(await x.prompt()).toBeUndefined();
    await x.fire("session_shutdown");
  } finally {
    if (saved.agent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved.agent;
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved.xdg;
  }
});

test("the state block is a persisted message: requests stay append-only", async () => {
  const x = setup([], "rpc");
  await x.fire("session_start");
  await until(() => server.feeds.length > 0);
  server.feeds.at(-1)!(untilRunning);
  await x.fire("tool_call", { input: { command: pair } });
  expect(x.handlers.get("context")).toBeUndefined();
  const history: any[] = [{ role: "user", timestamp: 1 }];
  const m1 = await x.prompt();
  expect(m1?.customType).toBe("pi-marimo-state");
  expect(m1?.display).toBe(false);
  history.push({ role: "custom", ...m1, timestamp: 2 }, { role: "assistant", timestamp: 3 });
  const request1 = [...history];
  history.push({ role: "user", timestamp: 4 });
  const m2 = await x.prompt();
  if (m2) history.push({ role: "custom", ...m2, timestamp: 5 });
  expect(history.slice(0, request1.length)).toEqual(request1);
  await x.fire("session_shutdown");
});

test("unchanged state adds no block", async () => {
  const x = setup([], "rpc");
  await x.fire("session_start");
  await until(() => server.feeds.length > 0);
  server.feeds.at(-1)!(untilRunning);
  await x.fire("tool_call", { input: { command: pair } });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const first = await x.prompt();
    await x.prompt();
    const third = await x.prompt();
    expect(first?.content).toBeDefined();
    expect(third).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
  await x.fire("session_shutdown");
});

test("the agent's changes show in the view until the user's next prompt", async () => {
  const x = setup();
  await x.fire("session_start");
  await until(() => server.feeds.length > 0);
  server.feeds.at(-1)!(untilRunning);
  await x.fire("tool_call", { input: { command: pair } });
  const section = x.of("activity:section")[0]?.section;
  await until(() => section.entries(Date.now()).length > 0);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 5_000);
  const tx = { op: "notebook-document-transaction", data: { op: "notebook-document-transaction", transaction: { source: "code-mode", changes: [{ type: "set-code", cellId: "PKri", code: "z = y / 1" }] } } };
  server.feeds.at(-1)!(`data: ${JSON.stringify(tx)}\n\n`);
  vi.useRealTimers();
  await section.open(section.entries(Date.now())[0].key, x.ui);
  const view = x.customs.at(-1)?.view;
  await until(() => view.render(120).join("\n").includes("agent: 1 changed"));
  view.handleInput("j");
  expect(view.render(120).join("\n")).toContain(statusIcon("changed"));
  expect(view.render(120).join("\n")).not.toContain("PKri");
  await x.fire("before_agent_start");
  expect(view.render(120).join("\n")).not.toContain(statusIcon("changed"));
  expect(view.render(120).join("\n")).not.toContain("agent: 1 changed");
  view.dispose();
  await x.fire("session_shutdown");
});
