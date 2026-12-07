// Auto mode's scope: notebooks under the cwd, outside hidden directories and other Git repositories below it.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MarimoWatcher } from "../src/core/watcher.js";
import { FakeMarimo } from "./fake-host.js";
import { frame } from "./host-frames.js";

const URL_A = "http://127.0.0.1:2799";

async function followed(cwd: string, paths: string[], repos: string[]): Promise<string[]> {
  const fake = new FakeMarimo({ root: "/", repos }, { [URL_A]: paths.map((path, i) => ({ id: `nb-${i}`, path, runtime: `rt-${i}` })) });
  const w = new MarimoWatcher({ io: fake.io(), findHosts: fake.hosts, cwd, pollMs: 60_000, onChange: () => undefined });
  w.start();
  await w.settle(2000);
  const out = w.followed().map((f) => f.attachment.path).sort();
  await w.stop();
  return out;
}

test("readiness requires the exact server and canonical file, not a stale scan", async () => {
  const fake = new FakeMarimo({ root: "/p", hold: true }, { [URL_A]: [{ id: "nb-1", path: "/p/nb.py", runtime: "rt-1" }] });
  const w = new MarimoWatcher({ io: fake.io(), findHosts: fake.hosts, cwd: "/p", pollMs: 60_000, onChange: () => undefined });
  w.start();
  try {
    while (!fake.streamOf("nb-1")) await new Promise(r => setTimeout(r, 5));
    const target = { url: URL_A, path: "/p/nb.py" };
    expect(await w.waitForReady(target, 30)).toBe(false);
    fake.feed("nb-1", fake.openFrames("nb-1"));
    expect(await w.waitForReady(target, 30)).toBe(true);
    expect(await w.waitForReady({ ...target, path: "/p/other.py" }, 30)).toBe(false);
    expect(await w.waitForReady({ ...target, url: "http://127.0.0.1:2800" }, 30)).toBe(false);
  } finally { await w.stop(); }
});

test("resolves ordered clear targets by follower identity without engagement side effects", async () => {
  const fake = new FakeMarimo({ root: "/p" }, {
    [URL_A]: [{ id: "nb-a", path: "/p/shared.py", runtime: "rt-a" }, { id: "nb-b", path: "/p/other.py", runtime: "rt-b" }],
    "http://127.0.0.1:2800": [{ id: "nb-c", path: "/p/shared.py", runtime: "rt-c" }],
  });
  let changes = 0;
  const w = new MarimoWatcher({ io: fake.io(), findHosts: fake.hosts, cwd: "/p", pollMs: 60_000, onChange: () => { changes++; } });
  w.start();
  try {
    await w.settle(100);
    const before = changes;
    const targets = [
      { url: "http://127.0.0.1:2800", file: "/p/shared.py" },
      { file: "/p/shared.py" }, { file: "/p/missing.py" },
      { url: URL_A, file: "/p/other.py", unresolved: true },
      { url: URL_A, file: "/p/other.py" },
      { url: "http://127.0.0.1:2800", file: "/p/shared.py" },
      { notebook: "nb-b" },
      { url: URL_A, session: "nb-a" },
    ];
    const resolved = w.resolvedTargets(targets);
    expect(resolved.map(f => [f.attachment.url, f.attachment.path])).toEqual([
      ["http://127.0.0.1:2800", "/p/shared.py"],
      [URL_A, "/p/other.py"],
      ["http://127.0.0.1:2800", "/p/shared.py"],
      [URL_A, "/p/other.py"],
      [URL_A, "/p/shared.py"],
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

describe("follower observation", () => {
  const path = "/p/nb.py";
  const pollMs = 100;

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  function fixture(options: { hold?: boolean; hosts?: boolean } = {}) {
    const fake = new FakeMarimo({ root: "/p", hold: options.hold ?? true }, { [URL_A]: [{ id: "nb-1", path, runtime: "rt-1" }] });
    let hosts = options.hosts ?? true;
    const w = new MarimoWatcher({ io: fake.io(), findHosts: async () => hosts ? fake.hosts() : [], cwd: "/p", pollMs, onChange: () => undefined });
    const state = () => w.followed()[0];
    const mutationCandidates = () => w.resolvedTargets([{ url: URL_A, file: path }]).filter(f => f.connection === "connected" && f.notebook.ready);
    return { w, fake, state, mutationCandidates, setHosts: (on: boolean) => { hosts = on; } };
  }

  test("a notebook connects on its snapshot, and its kernel's id is the attachment's identity", async () => {
    const { w, fake, state, mutationCandidates } = fixture();
    w.start();
    try {
      await tick();
      expect(state()).toMatchObject({ attachment: { url: URL_A, path, sessionId: "host-nb-1", notebookId: "nb-1", runtimeId: "rt-1" }, connection: "connecting", notebook: { ready: false } });
      expect(mutationCandidates()).toEqual([]);
      expect(fake.streamOf("nb-1")!.headers).toEqual({ Accept: "text/event-stream", Authorization: "Bearer host-token" });
      fake.feed("nb-1", fake.openFrames("nb-1"));
      expect(state()).toMatchObject({ connection: "connected", notebook: { ready: true } });
      expect(state()?.observationError).toBeUndefined();
      expect(w.seesBrowserEdits).toBe(true);
      expect(mutationCandidates()).toHaveLength(1);
    } finally { await w.stop(); }
  });

  test("a server is followed while its host record exists, and found again when it returns", async () => {
    const { w, state, setHosts } = fixture({ hold: false, hosts: false });
    w.start();
    try {
      await tick();
      expect(w.followed()).toEqual([]);
      setHosts(true);
      w.refresh();
      await tick(pollMs);
      expect(state()).toMatchObject({ connection: "connected", attachment: { notebookId: "nb-1" } });
      setHosts(false);
      w.refresh();
      await tick(pollMs);
      expect(w.followed()).toEqual([]);
    } finally { await w.stop(); }
  });

  test("a restarted kernel retargets the same notebook: the old stream is closed and its replay ignored", async () => {
    const { w, fake, state, mutationCandidates } = fixture();
    w.start();
    try {
      await tick();
      const first = fake.streamOf("nb-1")!;
      first.emit(fake.openFrames("nb-1"));
      const notebook = state()?.notebook;
      expect(mutationCandidates()).toHaveLength(1);
      // marimo: the old runtime stops and is removed, a new one starts and becomes ready.
      fake.servers.get(URL_A)![0]!.cells = [{ id: "fresh", code: "y = 2" }];
      fake.setRuntime(URL_A, "nb-1", "rt-2", "ready");
      await tick();
      expect(first.cancel).toHaveBeenCalledTimes(1);
      expect(state()?.notebook).toBe(notebook);
      expect(state()).toMatchObject({ attachment: { notebookId: "nb-1", runtimeId: "rt-2", sessionId: "host-nb-1" }, connection: "connecting", notebook: { ready: false } });
      expect(w.seesBrowserEdits).toBe(false);
      first.emit(frame("marimo", { marimo: { op: "cell-op", cell_id: "a", status: "running" } }));
      expect(mutationCandidates()).toEqual([]);
      const second = fake.streamOf("nb-1")!;
      expect(second).not.toBe(first);
      second.emit(fake.openFrames("nb-1"));
      expect(mutationCandidates()).toHaveLength(1);
      expect(state()?.notebook.order).toEqual(["fresh"]);
    } finally { await w.stop(); }
  });

  test("a stream that shows another kernel than the catalog's fills nothing and is retried", async () => {
    const { w, fake, state, mutationCandidates } = fixture();
    w.start();
    try {
      await tick();
      const first = fake.streamOf("nb-1")!;
      first.emit(frame("marimo", { marimo: { op: "cell-op", cell_id: "wrong", status: "running" } }) + frame("document", { document: { order: ["wrong"] } }) + frame("runtime", { runtime: { id: "rt-other", notebook_id: "nb-1", state: { status: "ready" } } }) + frame("ready", {}));
      await tick();
      expect(first.cancel).toHaveBeenCalledTimes(1);
      expect(state()).toMatchObject({ connection: "disconnected", observationError: "Notebook kernel changed before observation connected.", notebook: { ready: false, order: [] } });
      expect(w.seesBrowserEdits).toBe(false);
      expect(mutationCandidates()).toEqual([]);
      await tick(pollMs);
      const second = fake.streamOf("nb-1")!;
      expect(second).not.toBe(first);
      second.emit(fake.openFrames("nb-1"));
      expect(state()?.notebook.order).toEqual(["a"]);
      expect(state()?.observationError).toBeUndefined();
      expect(mutationCandidates()).toHaveLength(1);
    } finally { await w.stop(); }
  });

  test("a catalog stream that drops keeps the notebooks it knew, and following goes on", async () => {
    const { w, fake, state } = fixture({ hold: false });
    w.start();
    try {
      await tick();
      expect(state()).toMatchObject({ connection: "connected" });
      for (const c of fake.catalogs) c.end();
      await tick(pollMs * 3);
      expect(w.followed()).toHaveLength(1);
      expect(state()).toMatchObject({ connection: "connected", attachment: { runtimeId: "rt-1" } });
    } finally { await w.stop(); }
  });
});
