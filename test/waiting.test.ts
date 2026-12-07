// Notebooks of running servers that have no kernel yet: found in the servers' host catalogs, scoped like
// followed notebooks, shown in the footer as a `not open` line whose name is an OSC 8 link to the
// notebook, and opened with /marimo open.
import { afterEach, describe, expect, test } from "vitest";
import { MarimoWatcher, type Mode } from "../src/core/watcher.js";
import { waitingStatus, waitingUrl } from "../src/waiting.js";
import { type FakeNotebook, FakeMarimo } from "./fake-host.js";

const watchers: MarimoWatcher[] = [];
async function watch(fake: FakeMarimo, mode: Mode, cwd = "/w"): Promise<MarimoWatcher> {
  const w = new MarimoWatcher({ io: fake.io(), findHosts: fake.hosts, cwd, pollMs: 50, onChange: () => undefined });
  w.mode = mode;
  watchers.push(w);
  w.start();
  await w.settle(2000);
  return w;
}
afterEach(async () => {
  await Promise.all(watchers.splice(0).map((w) => w.stop()));
});

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const idle = (id: string, path: string): FakeNotebook => ({ id, path });
const url = (port: number) => `http://127.0.0.1:${port}`;

describe("the watcher's waiting servers", () => {
  test("auto: a server started on one notebook under the cwd waits, in file order; not other directories, hidden ones, or notebooks with a kernel", async () => {
    const fake = new FakeMarimo({ root: "/" }, {
      [url(2719)]: [idle("nb-b", "/w/b.py")],
      [url(2718)]: [idle("nb-a", "/w/a.py")],
      [url(2720)]: [idle("nb-c", "/elsewhere/c.py")],
      [url(2721)]: [idle("nb-d", "/w/.worktrees/x/d.py")],
      [url(2722)]: [{ id: "nb-e", path: "/w/e.py", runtime: "rt-e" }],
    });
    const w = await watch(fake, { kind: "auto" });
    await until(() => w.waiting().length === 2);
    expect(w.waiting().map((x) => [x.url, x.path, x.notebookId])).toEqual([[url(2718), "/w/a.py", "nb-a"], [url(2719), "/w/b.py", "nb-b"]]);
    // The notebook with a kernel is followed, not waiting.
    expect(w.followed().map((f) => f.attachment.path)).toEqual(["/w/e.py"]);
  });

  test("a directory server's notebooks wait only when pinned or opened by this session", async () => {
    const fake = new FakeMarimo({ root: "/w" }, { [url(2718)]: [idle("nb-x", "/w/x.py"), idle("nb-y", "/w/y.py")] });
    const auto = await watch(fake, { kind: "auto" });
    await new Promise((r) => setTimeout(r, 200));
    expect(auto.waiting()).toEqual([]);
    auto.include(["/w/y.py"]);
    await until(() => auto.waiting().length === 1);
    expect(auto.waiting()[0]).toMatchObject({ path: "/w/y.py", notebookId: "nb-y" });
    const pinned = await watch(fake, { kind: "pinned", paths: ["/w/x.py"] });
    await until(() => pinned.waiting().length === 1);
    expect(pinned.waiting()[0]).toMatchObject({ path: "/w/x.py", pinned: "/w/x.py" });
  });

  test("pinned: only the pinned notebook; off: none; a notebook that gets a kernel stops waiting", async () => {
    const fake = new FakeMarimo({ root: "/" }, { [url(2718)]: [idle("nb-a", "/w/a.py")], [url(2719)]: [idle("nb-b", "/w/b.py")] });
    const w = await watch(fake, { kind: "pinned", paths: ["/w/b.py"] });
    await until(() => w.waiting().length === 1);
    expect(w.waiting()[0]).toMatchObject({ path: "/w/b.py", pinned: "/w/b.py" });
    w.setMode({ kind: "off" });
    await until(() => w.waiting().length === 0);
    w.setMode({ kind: "auto" });
    await until(() => w.waiting().length === 2);
    fake.setRuntime(url(2718), "nb-a", "rt-a");
    await until(() => w.waiting().length === 1);
    expect(w.waiting()[0]!.path).toBe("/w/b.py");
    await until(() => w.followed().length === 1);
    expect(w.followed()[0]!.attachment.path).toBe("/w/a.py");
  });

  test("a notebook whose kernel is starting is neither waiting nor followed until it is ready", async () => {
    const fake = new FakeMarimo({ root: "/" }, { [url(2718)]: [{ id: "nb-a", path: "/w/a.py", runtime: "rt-a", status: "starting" }] });
    const w = await watch(fake, { kind: "auto" });
    await new Promise((r) => setTimeout(r, 150));
    expect(w.waiting()).toEqual([]);
    expect(w.followed()).toEqual([]);
    fake.setRuntime(url(2718), "nb-a", "rt-a", "ready");
    await until(() => w.followed().length === 1);
  });
});

describe("the footer line", () => {
  const w = { url: "http://127.0.0.1:2718", path: "/w/nb.py", canonicalPath: "/w/nb.py", notebookId: "nb-1" };

  test("keeps the status shape and links the notebook's name to its editor", () => {
    const linked = waitingStatus(w, true);
    expect(linked).toBe("marimo: \x1b]8;;http://127.0.0.1:2718/?file=%2Fw%2Fnb.py\x1b\\nb.py\x1b]8;;\x1b\\ · :2718 · not open");
    // Without links the text is the plain shape pi-status-footer and other footers parse.
    expect(waitingStatus(w, false)).toBe("marimo: nb.py · :2718 · not open");
    expect(waitingUrl(w)).toBe("http://127.0.0.1:2718/?file=%2Fw%2Fnb.py");
  });
});
