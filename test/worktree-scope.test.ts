// Two checkouts of one repository (the main one and a worktree, or two worktrees) each with its own
// copy of the same notebook: a session keeps to its own checkout's copy.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { MarimoWatcher } from "../src/core/watcher.js";
import { parentCwdOf, restoredList } from "../src/index.js";
import { type FakeNotebook, FakeMarimo } from "./fake-host.js";

const MAIN = "/r";
const TREE = "/r/.worktrees/b";
const OTHER = "/r/.worktrees/a";

const entry = (data: Record<string, unknown>) => ({ type: "custom", customType: "pi-marimo", data });

describe("restoring the notebooks a session opened and worked in", () => {
  const parentPaths = [`${OTHER}/nb.py`, `${OTHER}/fit.py`, `${MAIN}/top.py`];

  test("a worktree session forked from another checkout leaves the parent's other notebooks behind", () => {
    // Saved before entries named their cwd: only the fork tells where they came from.
    const legacy = [entry({ included: parentPaths }), entry({ included: [...parentPaths, `${TREE}/nb.py`] })];
    expect(restoredList(legacy, "included", TREE, TREE, MAIN)).toEqual({ paths: [`${TREE}/nb.py`], dropped: true });
    // Saved with the parent's cwd.
    const named = [entry({ engaged: parentPaths, cwd: MAIN })];
    expect(restoredList(named, "engaged", TREE, TREE, MAIN)).toEqual({ paths: [], dropped: true });
    // A parent session file that cannot be read counts as another checkout's.
    expect(restoredList(legacy, "included", TREE, TREE, "")).toMatchObject({ paths: [`${TREE}/nb.py`] });
  });

  test("a session keeps what it opened in its own checkout, wherever the notebooks are", () => {
    const own = [entry({ included: parentPaths, cwd: MAIN })];
    expect(restoredList(own, "included", MAIN, MAIN, undefined)).toEqual({ paths: parentPaths, dropped: false });
    // Lists saved before entries named their cwd, in a session that was not forked or forked in place.
    const legacy = [entry({ engaged: parentPaths })];
    expect(restoredList(legacy, "engaged", MAIN, MAIN, undefined).paths).toEqual(parentPaths);
    expect(restoredList(legacy, "engaged", MAIN, MAIN, MAIN).paths).toEqual(parentPaths);
    // Once a worktree session saved its scoped list with its own cwd, that list stands.
    const rescoped = [entry({ included: parentPaths, cwd: MAIN }), entry({ included: [`${TREE}/nb.py`, "/elsewhere/x.py"], cwd: TREE })];
    expect(restoredList(rescoped, "included", TREE, TREE, MAIN).paths).toEqual([`${TREE}/nb.py`, "/elsewhere/x.py"]);
  });

  test("compares against the canonical cwd the saved paths use", () => {
    const named = [entry({ included: ["/private/r/.worktrees/b/nb.py", "/private/r/x.py"], cwd: MAIN })];
    expect(restoredList(named, "included", TREE, "/private/r/.worktrees/b", MAIN).paths).toEqual(["/private/r/.worktrees/b/nb.py"]);
  });

  test("the parent's cwd comes from its session file's header", () => {
    const dir = mkdtempSync(join(tmpdir(), "pm-parent-"));
    try {
      const file = join(dir, "parent.jsonl");
      writeFileSync(file, `${JSON.stringify({ type: "session", cwd: MAIN })}\n${JSON.stringify({ type: "message" })}\n`);
      expect(parentCwdOf({ parentSession: file })).toBe(MAIN);
      expect(parentCwdOf({ parentSession: join(dir, "gone.jsonl") })).toBe("");
      expect(parentCwdOf({})).toBeUndefined();
      expect(parentCwdOf(null)).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("the follow limit", () => {
  const watchers: MarimoWatcher[] = [];
  afterEach(async () => { await Promise.all(watchers.splice(0).map((w) => w.stop())); });
  const url = (port: number) => `http://127.0.0.1:${port}`;

  async function watch(servers: Record<string, FakeNotebook[]>, include: string[], cwd = TREE): Promise<MarimoWatcher> {
    const fake = new FakeMarimo({ root: "/" }, servers);
    const w = new MarimoWatcher({ io: fake.io(), findHosts: fake.hosts, cwd, pollMs: 50, maxNotebooks: 2, onChange: () => undefined });
    watchers.push(w);
    w.include(include);
    w.start();
    await w.settle(2000);
    return w;
  }

  test("notebooks the session opened itself do not crowd out others, nor count against the limit", async () => {
    const others = [`${OTHER}/a.py`, `${OTHER}/b.py`, `${OTHER}/c.py`];
    const w = await watch({
      [url(2718)]: [
        ...others.map((path, i) => ({ id: `o-${i}`, path, runtime: `rt-o-${i}` })),
        { id: "t-1", path: `${TREE}/one.py`, runtime: "rt-t-1" },
        { id: "t-2", path: `${TREE}/two.py`, runtime: "rt-t-2" },
        { id: "t-3", path: `${TREE}/three.py`, runtime: "rt-t-3" },
      ],
    }, [...others, `${TREE}/mine.py`]);
    // All opened ones, and up to two more under the cwd.
    const paths = w.followed().map((f) => f.attachment.path).sort();
    expect(paths.filter((p) => p.startsWith(OTHER))).toEqual(others.sort());
    expect(paths.filter((p) => p.startsWith(TREE))).toHaveLength(2);
  });

  test("a waiting notebook the session opened shows however many others wait", async () => {
    const servers: Record<string, FakeNotebook[]> = {};
    const others = [`${OTHER}/a.py`, `${OTHER}/b.py`, `${OTHER}/c.py`];
    others.forEach((path, i) => { servers[url(2720 + i)] = [{ id: `o-${i}`, path }]; });
    // Sorted by path, the worktree's own notebook comes after the other checkout's.
    servers[url(2730)] = [{ id: "t-1", path: `${TREE}/mine.py` }];
    servers[url(2731)] = [{ id: "t-2", path: `${TREE}/local1.py` }];
    servers[url(2732)] = [{ id: "t-3", path: `${TREE}/local2.py` }];
    servers[url(2733)] = [{ id: "t-4", path: `${TREE}/local3.py` }];
    const w = await watch(servers, [...others, `${TREE}/mine.py`]);
    const waiting = w.waiting().map((x) => x.path);
    expect(waiting).toContain(`${TREE}/mine.py`);
    expect(waiting.filter((p) => p.startsWith(OTHER))).toHaveLength(3);
    expect(waiting.filter((p) => p.startsWith(`${TREE}/local`))).toHaveLength(2);
  });
});
