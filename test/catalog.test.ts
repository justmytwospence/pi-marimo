import { afterEach, expect, test, vi } from "vitest";
import { HostCatalogs, hostSessionId, serverUrlOf, sessionsOf } from "../src/core/catalog.js";
import type { HostRecord } from "../src/core/hosts.js";
import { FakeMarimo } from "./fake-host.js";
import { frame, hostRecord } from "./host-frames.js";

const A = "http://127.0.0.1:2718";
const made: HostCatalogs[] = [];
function catalogs(fake: FakeMarimo, hosts: () => Promise<HostRecord[]> = fake.hosts, onChange = vi.fn()) {
  const c = new HostCatalogs(fake.io({ sleep: () => ({ done: Promise.resolve(), cancel: () => undefined }) }), hosts, onChange, 60_000);
  made.push(c);
  return { c, onChange };
}
afterEach(() => { for (const c of made.splice(0)) c.dispose(); });

test("a host record's API url names its server", () => {
  expect(serverUrlOf({ url: `${A}/api/marimo/v1` })).toBe(A);
  expect(serverUrlOf({ url: `${A}/base/api/marimo/v1/` })).toBe(`${A}/base`);
  expect(hostSessionId("nb-1")).toBe("host-nb-1");
});

test("a catalog joins each notebook's relative path to its project's root, and lists only notebooks with a ready kernel", async () => {
  const fake = new FakeMarimo({ root: "/w" }, { [A]: [
    { id: "nb-a", path: "/w/a.py", runtime: "rt-a" },
    { id: "nb-sub", path: "/w/sub/b.py", runtime: "rt-b", status: "starting" },
    { id: "nb-idle", path: "/w/idle.py" },
  ] });
  const { c } = catalogs(fake);
  expect(c.list()).toEqual([]);
  await c.sync();
  expect(c.list().map((x) => x.url)).toEqual([A]);
  expect(c.list()[0]!.notebooks.map((n) => [n.notebookId, n.path, n.runtime?.status])).toEqual([
    ["nb-a", "/w/a.py", "ready"], ["nb-sub", "/w/sub/b.py", "starting"], ["nb-idle", "/w/idle.py", undefined],
  ]);
  expect(sessionsOf(c.list())).toEqual([{ url: A, path: "/w/a.py", notebookId: "nb-a", runtimeId: "rt-a", sessionId: "host-nb-a" }]);
  // The stream asked is the host's catalog, with the bearer.
  expect(fake.catalogs[0]!.url).toBe(`${A}/api/marimo/v1/events?kinds=project,notebook,runtime`);
  expect(fake.catalogs[0]!.headers).toEqual({ Authorization: "Bearer host-token", Accept: "text/event-stream" });
});

test("live changes after `ready` update the catalog and say so; removals drop what they name", async () => {
  const fake = new FakeMarimo({ root: "/w" }, { [A]: [{ id: "nb-a", path: "/w/a.py" }] });
  const { c, onChange } = catalogs(fake);
  await c.sync();
  expect(sessionsOf(c.list())).toEqual([]);
  const before = onChange.mock.calls.length;
  fake.setRuntime(A, "nb-a", "rt-1");
  expect(sessionsOf(c.list()).map((s) => s.runtimeId)).toEqual(["rt-1"]);
  expect(onChange.mock.calls.length).toBeGreaterThan(before);
  fake.setRuntime(A, "nb-a", "rt-2");
  expect(sessionsOf(c.list()).map((s) => s.runtimeId)).toEqual(["rt-2"]);
  fake.catalogs[0]!.emit(frame("notebook.removed", { id: "nb-a" }));
  expect(c.list()[0]!.notebooks).toEqual([]);
});

test("a stream that ends keeps what it knew and reopens; a rescan reopens it at once; a vanished record closes it", async () => {
  const fake = new FakeMarimo({ root: "/w" }, { [A]: [{ id: "nb-a", path: "/w/a.py", runtime: "rt-a" }] });
  let hosts = true;
  const { c } = catalogs(fake, async () => hosts ? fake.hosts() : []);
  await c.sync();
  fake.catalogs[0]!.end();
  expect(sessionsOf(c.list())).toHaveLength(1);
  await vi.waitFor(() => expect(fake.catalogs).toHaveLength(2));
  await c.sync(true);
  expect(fake.catalogs.length).toBeGreaterThanOrEqual(3);
  expect(fake.catalogs.at(-2)!.cancel).toHaveBeenCalled();
  hosts = false;
  await c.sync();
  expect(c.list()).toEqual([]);
  expect(fake.catalogs.at(-1)!.cancel).toHaveBeenCalled();
});

test("a host that never answers does not hold the scan for more than two seconds", async () => {
  vi.useFakeTimers();
  try {
    const fake = new FakeMarimo({ root: "/w" }, {});
    const never = { ...hostRecord(A) };
    const io = { ...fake.io(), stream: () => ({ done: new Promise<never>(() => undefined), cancel: () => undefined }), sleep: (ms: number) => { let t!: ReturnType<typeof setTimeout>; const done = new Promise<void>((r) => { t = setTimeout(r, ms); }); return { done, cancel: () => clearTimeout(t) }; } };
    const c = new HostCatalogs(io, async () => [never], () => undefined);
    made.push(c);
    let finished = false;
    void c.sync().then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(1900);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(finished).toBe(true);
    expect(c.list()).toEqual([]);
  } finally { vi.useRealTimers(); }
});
