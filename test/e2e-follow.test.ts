// Opt-in against a real marimo: PI_MARIMO_LIVE_TEST=1. No existing servers or notebooks are used.
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { ExecutionHost, type ExecutionRecord } from "../src/core/execution.js";
import { ExecutionWaveObserver } from "../src/core/execution-observer.js";
import type { Followed } from "../src/core/watcher.js";
import { COMPLETION_MESSAGE, ExecutionSession, registerExecutionTools, type ExecutionContext, type ExecutionPi } from "../src/executions.js";
import { notebookKey } from "../src/ui/identity.js";
import { NotebookView, type AgentNotebookTarget, type ViewActions, type ViewState } from "../src/ui/view.js";
import { liveMarimoFixture, marimoEnabled } from "./live-marimo.js";

type LiveFixture = ReturnType<typeof liveMarimoFixture>;

const NOTEBOOK = `import marimo

app = marimo.App()

@app.cell
def _():
    1
    return

@app.cell
def _():
    2
    return

if __name__ == "__main__":
    app.run()
`;

function nativeTools(fixture: LiveFixture, command: string[], followed: Followed[], liveFollowed: () => Followed[], engage: (f: Followed) => void) {
  // The CLI and its capability probe use the fixture's private home, just like its server.
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: fixture.dir, XDG_STATE_HOME: join(fixture.dir, "state"),
    XDG_CONFIG_HOME: join(fixture.dir, "config"), XDG_CACHE_HOME: join(fixture.dir, "cache"),
  };
  delete env.MARIMO_TOKEN;
  const host = new ExecutionHost({
    spawn: (bin, args, options) => spawn(bin, args, { ...options, env }),
    killGroup: (pid, signal) => { process.kill(-pid, signal); },
    observerFactory: options => new ExecutionWaveObserver({ ...options, io: fixture.io, token: "" }),
  });
  const entries: ReturnType<ExecutionContext["sessionManager"]["getBranch"]> = [];
  const leaf = () => entries.at(-1)?.id ?? null;
  const entry = () => ({ id: `entry-${entries.length + 1}`, parentId: leaf(), timestamp: new Date().toISOString() });
  const pi: ExecutionPi = {
    appendEntry: (customType, data) => { entries.push({ ...entry(), type: "custom", customType, data: structuredClone(data) }); },
    sendMessage: message => { entries.push({ ...entry(), type: "custom_message", ...structuredClone(message) }); },
  };
  const ctx: ExecutionContext = {
    cwd: fixture.dir,
    sessionManager: { getSessionId: () => "follow-test", getLeafId: leaf, getBranch: () => entries },
  };
  const manager = new ExecutionSession(pi, {
    host: () => host, command: () => ({ command, cwd: fixture.dir }), acquireTarget: async f => f.attachment, followed: liveFollowed, engage,
  });
  let execute: ToolDefinition["execute"] | undefined;
  registerExecutionTools({ registerTool: tool => {
    if (tool.name === "marimo_execute") execute = tool.execute as ToolDefinition["execute"];
  } }, manager);
  manager.start(ctx, { completion: { mode: "subscribed" } });
  manager.update(followed);
  return {
    host, entries,
    async execute(notebook: string, code: string, yield_ms = 20_000): Promise<ExecutionRecord> {
      if (!execute) throw new Error("Native marimo_execute tool was not registered");
      const result = await execute("follow-tool-call", { notebook, code, yield_ms }, fixture.signal, undefined, ctx as Parameters<typeof execute>[4]);
      return result.details as ExecutionRecord;
    },
    dispose() { manager.shutdown(); host.dispose(); },
  };
}

const tui = { requestRender: () => {}, terminal: { rows: 28, write: () => {} } } as ConstructorParameters<typeof NotebookView>[0];
const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };

function expectSuccess(record: ExecutionRecord | undefined, stdout: string) {
  expect(record).toMatchObject({ state: "succeeded", stdout: expect.stringContaining(stdout) });
}

test.skipIf(!marimoEnabled())("the notebook view follows native dispatches, not document waves or completions", async () => {
  const command = process.env.PI_MARIMO_LIVE_MARIMO?.split(" ").filter(Boolean) ?? ["marimo"];
  const fixture = liveMarimoFixture(command);
  const aFile = join(fixture.dir, "a.py");
  const bFile = join(fixture.dir, "b.py");
  writeFileSync(aFile, NOTEBOOK);
  writeFileSync(bFile, NOTEBOOK);
  await fixture.start(fixture.dir);
  const aSession = await fixture.attach(aFile);
  const bSession = await fixture.attach(bFile);
  const watcher = fixture.watch();
  const [a, b] = await Promise.all([fixture.follow(aFile, aSession), fixture.follow(bFile, bSession)]);
  const aKey = notebookKey(a);
  const bKey = notebookKey(b);
  expect(aKey).not.toBe(bKey);
  const waveIds = () => [a.notebook.chain.current?.id, b.notebook.chain.current?.id];
  const initialWaves = waveIds();

  let target: AgentNotebookTarget | undefined;
  const listeners = new Set<() => void>();
  const tools = nativeTools(fixture, command, [a, b], () => watcher.followed(), f => {
    target = { key: notebookKey(f), seq: (target?.seq ?? 0) + 1 };
    for (const listener of listeners) listener();
  });
  const scratch = async (file: string, marker: string) => {
    expectSuccess(await tools.execute(file, `print(${JSON.stringify(marker)})`), marker);
    expect(waveIds()).toEqual(initialWaves);
  };
  const actions: ViewActions = {
    followed: () => [a, b], interrupt: async () => {}, openInBrowser: () => {}, autoFollow: "manual",
    agentTarget: () => target,
    onAgentTarget: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    notebookStates: new Map<string, ViewState>(),
  };
  let view: NotebookView | undefined;
  let locked = false;
  let transfer: { key: string; state: ViewState } | undefined;
  // Mock Date only: keyboard grace is deterministic while subprocesses, SSE, and timers stay real.
  vi.useFakeTimers({ toFake: ["Date"] });
  const afterGrace = () => vi.setSystemTime(Date.now() + 6000);
  try {
    view = new NotebookView(tui, theme, aKey, actions, () => {});
    await scratch(bFile, "full-screen-pinned");
    view.render(100);
    expect(view.notebook).toBe(aKey);
    expect(view.snapshot().notebookFollowOverride).toBeUndefined();
    view.dispose();

    view = new NotebookView(tui, theme, aKey, {
      ...actions,
      docked: { focused: () => true, focusMain: () => {}, locked: () => locked },
      undock: (key, state) => { transfer = { key, state }; },
    }, () => {});
    await scratch(aFile, "scratch-a");
    expect(view.notebook).toBe(aKey);

    // Hold B inside the scratch request until A has dispatched and completed. B must switch the
    // view before it completes, and its later completion must not reclaim attention from A.
    const releaseB = join(fixture.dir, "release-b");
    const startedB = `${releaseB}.started`;
    const background = await tools.execute(bFile, `from pathlib import Path
import time
release = Path(${JSON.stringify(releaseB)})
release.with_suffix(".started").touch()
deadline = time.monotonic() + 45
while not release.exists():
    if time.monotonic() >= deadline:
        raise TimeoutError("test did not release B")
    time.sleep(0.05)
print("background-b-finished")`, 0);
    expect(background).toMatchObject({ detached: true, state: expect.stringMatching(/^(starting|running)$/) });
    expect(view.notebook).toBe(bKey);
    await vi.waitFor(() => expect(existsSync(startedB)).toBe(true), { timeout: 20_000 });
    expect(waveIds()).toEqual(initialWaves);
    await scratch(aFile, "scratch-a-again");
    expect(view.notebook).toBe(aKey);
    const latest = target;
    writeFileSync(releaseB, "");
    expectSuccess(await tools.host.waitForResult(background.id, 20_000, fixture.signal), "background-b-finished");
    await vi.waitFor(() => expect(tools.entries).toContainEqual(expect.objectContaining({
      type: "custom_message", customType: COMPLETION_MESSAGE,
      details: expect.objectContaining({ ids: [`pi-marimo-execution:${background.id}`] }),
    })));
    view.render(100);
    expect(view.notebook).toBe(aKey);
    expect(target).toEqual(latest);
    expect(waveIds()).toEqual(initialWaves);

    // Manual notebook selection and cell navigation start the keyboard grace period.
    view.handleInput("}");
    expect(view.notebook).toBe(bKey);
    view.render(100);
    view.handleInput("j");
    const reading = { cursor: b.notebook.order[1], follow: false };
    expect(reading.cursor).toBeDefined();
    expect(view.snapshot()).toMatchObject(reading);
    await scratch(aFile, "during-keyboard-grace");
    expect(view.notebook).toBe(bKey);
    afterGrace();
    view.render(100);
    expect(view.notebook).toBe(bKey); // The ignored target is not deferred.

    locked = true; // A dialog owned by the split host has the keyboard.
    await scratch(aFile, "while-host-locked");
    expect(view.notebook).toBe(bKey);
    locked = false;
    view.render(100);
    expect(view.notebook).toBe(bKey);
    await scratch(aFile, "after-unlock");
    expect(view.notebook).toBe(aKey);
    await scratch(bFile, "return-to-reading");
    expect(view.notebook).toBe(bKey);
    view.render(100);
    expect(view.snapshot()).toMatchObject(reading);

    view.handleInput("J");
    view.handleInput("f");
    expect(view.snapshot()).toMatchObject({ notebookFollowOverride: false, follow: true });
    afterGrace();
    await scratch(aFile, "while-pinned");
    expect(view.notebook).toBe(bKey);
    view.handleInput("J");
    expect(view.notebook).toBe(aKey); // Explicit follow catches the latest consumed target immediately.
    expect(view.snapshot().notebookFollowOverride).toBe(true);

    view.handleInput("|");
    if (!transfer) throw new Error("Docked view did not hand off its state");
    expect(transfer.key).toBe(aKey);
    view.dispose();
    view = new NotebookView(tui, theme, transfer.key, { ...actions, initial: transfer.state }, () => {});
    expect(view.snapshot()).toMatchObject({ notebookFollowOverride: true, seenNotebookTarget: transfer.state.seenNotebookTarget });
    afterGrace();
    await scratch(bFile, "full-screen-explicit-follow");
    expect(view.notebook).toBe(bKey);
  } finally {
    view?.dispose();
    tools.dispose();
    vi.useRealTimers();
  }
}, 120_000);
