import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { SessionDecoder } from "../src/core/sse.js";
import { decodeBrowserFrame, liveMarimoFixture, marimoEnabled } from "./live-marimo.js";

const fake = fileURLToPath(new URL("./fixtures/fake-live-marimo.mjs", import.meta.url));
const fixtureFor = (mode: string) => liveMarimoFixture([process.execPath, fake, mode]);
const posixTest = test.skipIf(process.platform === "win32");

afterEach(() => { vi.unstubAllEnvs(); });

test("live tests are opt-in", () => {
  vi.stubEnv("PI_MARIMO_LIVE_TEST", "0");
  vi.stubEnv("PI_MARIMO_LIVE_MARIMO", "/definitely/missing/marimo");
  expect(marimoEnabled()).toBe(false);
});

posixTest("an opted-in missing executable fails rather than skipping", async () => {
  vi.stubEnv("PI_MARIMO_LIVE_TEST", "1");
  vi.stubEnv("PI_MARIMO_LIVE_MARIMO", "/definitely/missing/marimo");
  expect(marimoEnabled()).toBe(true);
  const fixture = liveMarimoFixture();
  await expect(fixture.start(fixture.dir)).rejects.toThrow(/live marimo waiting.*could not run .* ENOENT/);
});

test("browser frames carry host events, and a snapshot's kernel-ready only once it ends", () => {
  const decoder = new SessionDecoder();
  const host = (event: string, data: unknown) => decodeBrowserFrame(JSON.stringify({ event, data }), decoder);
  expect(host("cell", { cell: { id: "cell", code: "x = 1" } })).toEqual([]);
  expect(host("document", { document: { order: ["cell"] } })).toEqual([]);
  expect(host("runtime", { runtime: { id: "rt-1", state: { status: "ready" } } })).toEqual([]);
  expect(host("ready", {})).toEqual([{
    op: "kernel-ready", data: expect.objectContaining({ cell_ids: ["cell"], codes: ["x = 1"], names: ["_"], configs: [{}], runtime_id: "rt-1" }),
  }]);
  expect(host("marimo", { marimo: { op: "completed-run", run_id: null } })).toEqual([{ op: "completed-run", data: { op: "completed-run", run_id: null } }]);
  expect(() => decodeBrowserFrame(JSON.stringify({ op: "cell-op", data: {} }), decoder)).toThrow(/expected a host/);
  expect(() => decodeBrowserFrame("{}", decoder)).toThrow(/expected a host/);
});

posixTest("early exit includes only the bounded stderr tail", async () => {
  const fixture = fixtureFor("early-exit");
  const error = await fixture.start(fixture.dir, 10_000).catch((error: Error) => error);
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toMatch(/exit 3[\s\S]*last line from marimo/);
  expect(message).not.toContain("start-of-stderr");
  expect(message.length).toBeLessThan(4300);
});
