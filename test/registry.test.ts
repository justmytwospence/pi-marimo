import { describe, expect, test, vi } from "vitest";
import type { Io } from "../src/core/io.js";
import { listSessions, resolveObserverConnection } from "../src/core/registry.js";

test("listSessions keeps marimo main's notebook id", async () => {
  const io = { getJson: async () => ({ s_1: { path: "/w/nb.py", notebook_id: "nb-1" }, s_2: { filename: "/w/b.py" } }) } as never;
  expect(await listSessions(io, "http://x")).toEqual([
    { url: "http://x", sessionId: "s_1", path: "/w/nb.py", notebookId: "nb-1" },
    { url: "http://x", sessionId: "s_2", path: "/w/b.py" },
  ]);
});

test("listSessions keeps marimo 0.25.2's stable pair session id apart from the socket's", async () => {
  const io = { getJson: async () => ({ "s-socket": { path: "/w/nb.py", session_id: "sess-stable" }, s_old: { path: "/w/old.py", session_id: "" } }) } as never;
  expect(await listSessions(io, "http://x")).toEqual([
    { url: "http://x", sessionId: "s-socket", path: "/w/nb.py", pairSessionId: "sess-stable" },
    { url: "http://x", sessionId: "s_old", path: "/w/old.py" },
  ]);
});

describe("resolveObserverConnection", () => {
  const target = { url: "http://x", sessionId: "browser", path: "/w/alias/nb.py", pairSessionId: "sess-stable" };
  const row = { path: "/repo/nb.py", session_id: "sess-stable" };
  const ownId = "pi-owned";
  const unavailable = "Cannot safely observe this notebook: session lookup unavailable or target changed.";
  function fixture(body: unknown) {
    return {
      getJson: vi.fn(async () => body),
      realpath: vi.fn(async (p: string) => p.replace(/^\/w\/alias\//u, "/repo/")),
    } satisfies Pick<Io, "getJson" | "realpath">;
  }
  const resolve = (body: unknown, id = ownId, selected: Omit<typeof target, "pairSessionId"> & { pairSessionId?: string } = target) =>
    resolveObserverConnection(fixture(body) as unknown as Io, selected, id);

  test("uses the own ID and registry's stable ID for a unique canonical holder, with unrelated files present", async () => {
    const io = fixture({ browser: { ...row, path: "/repo/./nb.py" }, other: { filename: "/w/alias/other.py" } });
    await expect(resolveObserverConnection(io as unknown as Io, target, ownId, "private-token")).resolves.toEqual({
      consumerId: ownId, expectedStableSessionId: "sess-stable",
    });
    expect(io.getJson).toHaveBeenCalledWith("http://x/api/sessions", { Authorization: "Bearer private-token" }, 2000);
    expect(io.realpath).toHaveBeenCalledWith(target.path);
  });

  test("uses stable identity from the registry even if the selection was legacy, and supports a unique legacy holder", async () => {
    const selected = { ...target, pairSessionId: undefined };
    await expect(resolve({ browser: row }, ownId, selected)).resolves.toEqual({ consumerId: ownId, expectedStableSessionId: "sess-stable" });
    await expect(resolve({ browser: { path: row.path } }, ownId, selected)).resolves.toEqual({ consumerId: ownId });
  });

  test.each(["", " \t"])("refuses an explicitly blank stable ID %j even for a legacy target", async session_id => {
    await expect(resolve({ browser: { ...row, session_id } }, ownId, { ...target, pairSessionId: undefined })).rejects.toThrow(unavailable);
  });

  test("untitled sessions are not saved-file holders, but their routing and stable IDs are reserved", async () => {
    const untitled = { path: null, filename: null, session_id: "sess-untitled" };
    const io = fixture({ browser: row, untitled });
    await expect(listSessions(io as unknown as Io, target.url, undefined, { strict: true })).resolves.toEqual([
      { url: target.url, sessionId: "browser", path: row.path, pairSessionId: "sess-stable" },
    ]);
    await expect(resolveObserverConnection(io as unknown as Io, target, ownId)).resolves.toEqual({
      consumerId: ownId, expectedStableSessionId: "sess-stable",
    });
    expect(io.realpath.mock.calls.flat()).toEqual([target.path, row.path]);
    for (const id of ["untitled", "sess-untitled"]) {
      await expect(resolve({ browser: row, untitled }, id)).rejects.toThrow("observer connection ID collision");
    }
  });

  test("refuses duplicate canonical holders even with a stable ID for the desired notebook", async () => {
    await expect(resolve({ browser: row, oldEditor: { filename: target.path, session_id: "sess-old" } })).rejects.toThrow(
      "Cannot safely observe this notebook: multiple kernels hold the same file; refusing to reuse an editor connection ID.",
    );
  });

  test.each([
    ["wrong stable ID", { browser: { ...row, session_id: "sess-other" } }],
    ["missing stable ID", { browser: { path: row.path } }],
    ["changed routing ID", { replacement: row }],
    ["changed file", { browser: { ...row, path: "/repo/other.py" } }],
    ["empty registry", {}],
    ["failed lookup", undefined],
    ["null registry", null],
    ["non-object registry", "not JSON object"],
    ["array registry", [row]],
    ["malformed row", { browser: row, suspect: {} }],
    ["only one null path field", { browser: row, suspect: { path: null } }],
    ["invalid path with filename fallback", { browser: row, suspect: { path: true, filename: "/repo/other.py" } }],
    ["malformed stable ID", { browser: row, suspect: { path: "/other.py", session_id: 42 } }],
  ])("refuses %s", async (_label, body) => {
    await expect(resolve(body)).rejects.toThrow(unavailable);
  });

  test.each(["browser", "sess-stable", "other-editor", "sess-other"])("rejects own-ID collision with %s", async id => {
    await expect(resolve({ browser: row, "other-editor": { path: "/repo/other.py", session_id: "sess-other" } }, id)).rejects.toThrow("observer connection ID collision");
  });

  test("masks failures from HTTP and realpath", async () => {
    const io = fixture({ browser: row, other: { path: "/repo/other.py" } });
    io.getJson.mockRejectedValueOnce(new Error("private URL with token"));
    await expect(resolveObserverConnection(io as unknown as Io, target, ownId)).rejects.toThrow(unavailable);
    io.realpath.mockRejectedValueOnce(new Error("private path"));
    await expect(resolveObserverConnection(io as unknown as Io, target, ownId)).rejects.toThrow(unavailable);
    io.realpath.mockImplementation(async p => {
      if (p === "/repo/other.py") throw new Error("cannot rule out a duplicate");
      return row.path;
    });
    await expect(resolveObserverConnection(io as unknown as Io, target, ownId)).rejects.toThrow(unavailable);
    const missing = { ...fixture({ browser: row }), exists: async () => false };
    await expect(resolveObserverConnection(missing as unknown as Io, target, ownId)).rejects.toThrow(unavailable);
  });

  test("ordinary discovery keeps its permissive behavior", async () => {
    const io = fixture({ browser: row, ignored: null, unsupported: { session_id: "sess-other" } });
    expect(await listSessions(io as unknown as Io, target.url)).toEqual([
      { url: target.url, sessionId: "browser", path: row.path, pairSessionId: "sess-stable" },
    ]);
  });
});
