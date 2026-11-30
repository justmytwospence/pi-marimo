// Auto mode's scope: notebooks under the cwd, outside hidden directories and other Git repositories below it.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Cancellable, Io, StreamEnd } from "../src/core/io.js";
import { MarimoWatcher } from "../src/core/watcher.js";

function io(paths: string[], repos: string[]): Io {
  return {
    registryEntries: async () => [{ port: 2799, host: "127.0.0.1" }],
    getJson: async (url: string) => (url.endsWith("/api/sessions") ? Object.fromEntries(paths.map((path, i) => [`s${i}`, { path }])) : undefined),
    stream: (): Cancellable<StreamEnd> => { let end!: (e: StreamEnd) => void; return { done: new Promise((r) => (end = r)), cancel: () => end({ ok: true }) }; },
    exists: async (p: string) => !p.endsWith("/.git") || repos.some((r) => p === `${r}/.git`),
    realpath: async (p: string) => p,
    sleep: (ms: number): Cancellable<void> => { let t: ReturnType<typeof setTimeout>; let wake!: () => void; const done = new Promise<void>((r) => { wake = r; t = setTimeout(r, ms); }); return { done, cancel: () => { clearTimeout(t); wake(); } }; },
  };
}

async function followed(cwd: string, paths: string[], repos: string[]): Promise<string[]> {
  const w = new MarimoWatcher({ io: io(paths, repos), cwd, pollMs: 60_000, onChange: () => undefined });
  w.start();
  await w.settle(2000);
  const out = w.followed().map((f) => f.attachment.path).sort();
  await w.stop();
  return out;
}

test("readiness requires the exact server, canonical file and session, not a stale scan", async () => {
  const fake = io(["/p/nb.py"], []);
  let feed: ((text: string) => void) | undefined;
  fake.stream = (_url, _headers, onText) => { feed = onText; let end!: (e: StreamEnd) => void; return { done: new Promise(r => { end = r; }), cancel: () => end({ ok: true }) }; };
  const w = new MarimoWatcher({ io: fake, cwd: "/p", pollMs: 60_000, onChange: () => undefined });
  w.start();
  try {
    while (!feed) await new Promise(r => setTimeout(r, 5));
    const target = { url: "http://127.0.0.1:2799", path: "/p/nb.py", sessionId: "s0" };
    expect(await w.waitForReady(target, 30)).toBe(false);
    feed(readFileSync(new URL("./fixtures/kiosk-run.sse", import.meta.url), "utf8"));
    expect(await w.waitForReady(target, 30)).toBe(true);
    expect(await w.waitForReady({ ...target, sessionId: "other" }, 30)).toBe(false);
    expect(await w.waitForReady({ ...target, path: "/p/other.py" }, 30)).toBe(false);
    expect(await w.waitForReady({ ...target, url: "http://127.0.0.1:2800" }, 30)).toBe(false);
  } finally { await w.stop(); }
});

test("resolves ordered clear targets by follower identity without engagement side effects", async () => {
  const fake = io([], []);
  fake.registryEntries = async () => [2799, 2800].map(port => ({ port, host: "127.0.0.1" }));
  fake.getJson = async (url) => url.endsWith("/api/sessions")
    ? new URL(url).port === "2799" ? { a: { path: "/p/shared.py" }, b: { path: "/p/other.py" } } : { c: { path: "/p/shared.py" } }
    : undefined;
  let changes = 0;
  const w = new MarimoWatcher({ io: fake, cwd: "/p", pollMs: 60_000, onChange: () => { changes++; } });
  w.start();
  try {
    await w.settle(100);
    const before = changes;
    const targets = [
      { url: "http://127.0.0.1:2800", file: "/p/shared.py" },
      { file: "/p/shared.py" }, { file: "/p/missing.py" },
      { url: "http://127.0.0.1:2799", file: "/p/other.py", unresolved: true },
      { url: "http://127.0.0.1:2799", file: "/p/other.py" },
      { url: "http://127.0.0.1:2800", file: "/p/shared.py" },
    ];
    const resolved = w.resolvedTargets(targets);
    expect(resolved.map(f => [f.attachment.url, f.attachment.path])).toEqual([
      ["http://127.0.0.1:2800", "/p/shared.py"],
      ["http://127.0.0.1:2799", "/p/other.py"],
      ["http://127.0.0.1:2800", "/p/shared.py"],
    ]);
    expect(resolved[0]!.notebook).toBe(resolved[2]!.notebook);
    expect(w.engaged()).toEqual([]);
    expect(w.followed().every(f => f.touchedAt === 0 && !f.engaged)).toBe(true);
    expect(changes).toBe(before);
  } finally { await w.stop(); }
});

test("started in a directory of projects, notebooks in the projects' repositories are not followed", async () => {
  const paths = ["/p/scratch.py", "/p/alpha/nb.py", "/p/alpha/sub/deep.py", "/p/beta/notebooks/fit.py", "/p/.hidden/x.py"];
  expect(await followed("/p", paths, ["/p/alpha", "/p/beta"])).toEqual(["/p/scratch.py"]);
  // Inside one repository, its own notebooks are, a nested repository's (a submodule) are not.
  expect(await followed("/p/alpha", paths, ["/p/alpha", "/p/alpha/sub"])).toEqual(["/p/alpha/nb.py"]);
});

describe("safe follower observation", () => {
  const path = "/p/nb.py";
  const url = "http://127.0.0.1:2799";
  const selected = { url, file: path };
  const stable = "sess-browser";
  const browser = { path, session_id: stable };
  const pollMs = 100;
  const frame = (op: string, data: unknown) => `data: ${JSON.stringify({ op, data })}\n\n`;
  const ready = (id = stable, cell = "a") => frame("kernel-ready", { stable_session_id: id, cell_ids: [cell], codes: ["x = 1"] });

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  function fixture(body: unknown = { browser }) {
    const fake = io([], []);
    const getJson = vi.fn(async (): Promise<unknown> => body);
    fake.getJson = getJson;
    const streams: Array<{ id: string | null; emit: (text: string) => void; cancel: () => void }> = [];
    fake.stream = (request, _headers, emit) => {
      let end!: (result: StreamEnd) => void;
      const done = new Promise<StreamEnd>(resolve => { end = resolve; });
      const cancel = vi.fn(() => end({ ok: true }));
      streams.push({ id: new URL(request).searchParams.get("session_id"), emit, cancel });
      return { done, cancel };
    };
    const w = new MarimoWatcher({ io: fake, cwd: "/p", pollMs, onChange: () => undefined });
    const state = () => w.followed()[0];
    const mutationCandidates = () => w.resolvedTargets([selected]).filter(f => f.connection === "connected" && f.notebook.ready);
    return { w, getJson, streams, state, mutationCandidates };
  }

  test("duplicates open no stream, and a unique holder recovers without reusing an editor ID", async () => {
    const { w, getJson, streams, state, mutationCandidates } = fixture({ older: { path, session_id: "sess-older" }, browser });
    w.start();
    try {
      await tick();
      expect(streams).toHaveLength(0);
      expect(state()).toMatchObject({ attachment: { sessionId: "browser", pairSessionId: stable }, connection: "disconnected", observationError: expect.stringContaining("multiple kernels"), notebook: { ready: false } });
      expect(mutationCandidates()).toEqual([]);
      expect(w.seesBrowserEdits).toBe(false);
      getJson.mockResolvedValue({ browser });
      await tick(pollMs - 1);
      expect(streams).toHaveLength(0);
      await tick(1);
      expect(streams).toHaveLength(1);
      expect(streams[0]!.id).toMatch(/^pi-marimo-/u);
      expect(["browser", "older", stable, "sess-older"]).not.toContain(streams[0]!.id);
      expect(mutationCandidates()).toEqual([]);
      streams[0]!.emit(ready());
      expect(state()).toMatchObject({ connection: "connected", notebook: { ready: true } });
      expect(state()?.observationError).toBeUndefined();
      expect(w.seesBrowserEdits).toBe(true);
      expect(mutationCandidates()).toHaveLength(1);
    } finally { await w.stop(); }
  });

  test("unavailable lookup reports a safe error and retries at the normal poll interval", async () => {
    const { w, getJson, streams, state, mutationCandidates } = fixture();
    getJson.mockResolvedValueOnce({ browser }).mockRejectedValueOnce(new Error("private token")).mockResolvedValue(undefined);
    w.start();
    try {
      await tick();
      expect(streams).toHaveLength(0);
      expect(state()).toMatchObject({ connection: "disconnected", observationError: "Cannot safely observe this notebook: session lookup unavailable or target changed.", notebook: { ready: false } });
      expect(mutationCandidates()).toEqual([]);
      await tick(pollMs * 2);
      expect(streams).toHaveLength(0);
      expect(state()).toMatchObject({ connection: "disconnected", observationError: expect.stringContaining("lookup unavailable") });
      await expect(w.list({ strict: true })).rejects.toThrow("session lookup unavailable");
      getJson.mockResolvedValue({ browser });
      await tick(pollMs);
      expect(streams).toHaveLength(1);
      expect(state()?.observationError).toContain("lookup unavailable");
      expect(w.seesBrowserEdits).toBe(false);
      streams[0]!.emit(ready());
      expect(state()?.observationError).toBeUndefined();
      expect(mutationCandidates()).toHaveLength(1);
    } finally { await w.stop(); }
  });

  test("mismatched replay cannot fill the notebook or enable mutation; retry rechecks the registry", async () => {
    const { w, getJson, streams, state, mutationCandidates } = fixture();
    w.start();
    try {
      await tick();
      const first = streams[0]!;
      first.emit(frame("cell-op", { cell_id: "wrong", status: "running" }) + ready("sess-other", "wrong"));
      first.emit(ready());
      await tick();
      expect(first.cancel).toHaveBeenCalledTimes(1);
      expect(state()).toMatchObject({ connection: "disconnected", observationError: "Notebook kernel changed before observation connected.", notebook: { ready: false, order: [] } });
      expect(w.seesBrowserEdits).toBe(false);
      expect(mutationCandidates()).toEqual([]);
      const lookups = getJson.mock.calls.length;
      await tick(pollMs);
      expect(getJson.mock.calls.length).toBeGreaterThan(lookups);
      expect(streams).toHaveLength(2);
      expect(streams[1]!.id).toBe(first.id);
      streams[1]!.emit(ready());
      expect(state()?.notebook.order).toEqual(["a"]);
      expect(state()?.observationError).toBeUndefined();
      expect(mutationCandidates()).toHaveLength(1);
    } finally { await w.stop(); }
  });

  test.each([undefined, "", " \t"])("preserves a verified stable target if the same routing ID reports %j", async session_id => {
    const { w, getJson, streams, state, mutationCandidates } = fixture();
    w.start();
    try {
      await tick();
      const first = streams[0]!;
      first.emit(ready());
      expect(mutationCandidates()).toHaveLength(1);
      getJson.mockResolvedValue({ browser: { path, session_id } });
      w.refresh();
      await tick(pollMs);
      expect(first.cancel).toHaveBeenCalledTimes(1);
      expect(streams).toHaveLength(1);
      expect(state()).toMatchObject({ attachment: { sessionId: "browser", pairSessionId: stable }, connection: "disconnected",
        observationError: expect.stringContaining("lookup unavailable or target changed"), notebook: { ready: false, order: [] } });
      first.emit(ready("sess-other", "wrong"));
      expect(w.seesBrowserEdits).toBe(false);
      expect(mutationCandidates()).toEqual([]);

      getJson.mockResolvedValue({ browser });
      w.refresh();
      await tick();
      expect(streams).toHaveLength(2);
      streams[1]!.emit(ready("sess-other", "wrong"));
      await tick();
      expect(state()).toMatchObject({ connection: "disconnected", notebook: { ready: false, order: [] } });
      expect(mutationCandidates()).toEqual([]);
      await tick(pollMs);
      streams[2]!.emit(ready());
      expect(state()?.observationError).toBeUndefined();
      expect(mutationCandidates()).toHaveLength(1);
    } finally { await w.stop(); }
  });

  test.each(["browser", "replacement"])("retargets a new stable kernel under routing ID %s", async routing => {
    const { w, getJson, streams, state, mutationCandidates } = fixture();
    w.start();
    try {
      await tick();
      const first = streams[0]!;
      first.emit(ready());
      const notebook = state()?.notebook;
      const nextStable = "sess-replacement";
      getJson.mockResolvedValue({ [routing]: { path, session_id: nextStable } });
      w.refresh();
      await tick();
      expect(first.cancel).toHaveBeenCalledTimes(1);
      expect(streams).toHaveLength(2);
      expect(state()?.notebook).toBe(notebook);
      expect(state()).toMatchObject({ attachment: { sessionId: routing, pairSessionId: nextStable }, connection: "connecting", notebook: { ready: false } });
      expect(w.seesBrowserEdits).toBe(false);
      first.emit(ready(stable, "stale-replay"));
      expect(mutationCandidates()).toEqual([]);
      streams[1]!.emit(ready(nextStable, "fresh"));
      expect(mutationCandidates()).toHaveLength(1);
      expect(state()?.notebook.order).toEqual(["fresh"]);
    } finally { await w.stop(); }
  });

  test("a lookup finishing after retarget cannot open the superseded stream", async () => {
    const { w, getJson, streams, state } = fixture();
    let finishLookup!: (body: unknown) => void;
    const pending = new Promise(resolve => { finishLookup = resolve; });
    getJson.mockResolvedValueOnce({ browser }).mockReturnValueOnce(pending);
    w.start();
    try {
      await tick();
      expect(getJson).toHaveBeenCalledTimes(2);
      expect(streams).toHaveLength(0);
      getJson.mockResolvedValue({ replacement: { path, session_id: "sess-new" } });
      w.refresh();
      await tick();
      expect(state()?.attachment.sessionId).toBe("replacement");
      finishLookup({ browser });
      await tick();
      expect(streams).toHaveLength(1);
      streams[0]!.emit(ready("sess-new"));
      expect(state()?.connection).toBe("connected");
    } finally { await w.stop(); }
  });
});
