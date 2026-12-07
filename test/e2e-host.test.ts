// Opt-in against a real marimo server (released or main): PI_MARIMO_LIVE_TEST=1. On a host-capable
// marimo (main) it also checks the host protocol path; PI_MARIMO_LIVE_MARIMO picks the marimo command.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { interruptKernel, runCells } from "../src/core/kernel.js";
import { PairInbox } from "../src/core/pair-inbox.js";
import { SseParser } from "../src/core/sse.js";
import { liveMarimoFixture, marimoEnabled } from "./live-marimo.js";

const NOTEBOOK = `import marimo

app = marimo.App()


@app.cell
def _():
    import time
    return (time,)


@app.cell
def _(time):
    time.sleep(1)
    y = 1
    print("hello")
    return (y,)


@app.cell
def _(y):
    z = y + 1
    z
    return (z,)


if __name__ == "__main__":
    app.run()
`;

test.skipIf(!marimoEnabled())("follows, runs and interrupts a notebook on this marimo (host path when it has one)", async () => {
  const fixture = liveMarimoFixture();
  const file = join(fixture.dir, "nb.py");
  writeFileSync(file, NOTEBOOK);
  // Only the pinned host lane requires the host protocol.
  const requireHost = process.env.PI_MARIMO_REQUIRE_HOST === "1";
  const url = await fixture.start(file);
  const sessionId = await fixture.attach(file, { requireNotebookId: requireHost });
  fixture.watch();
  const f = await fixture.follow(file, sessionId);
  await fixture.ready("watched notebook document", () => f.notebook.order.length === 3);
  expect(f.notebook.ordered().map((c) => c.code.split("\n")[0])).toEqual(["import time", "time.sleep(1)", "z = y + 1"]);

  // Resolve the private host record before running.
  const notebookId = f.attachment.notebookId;
  if (requireHost) expect(notebookId).toBeTruthy();
  const host = notebookId ? await fixture.ready("host protocol registration", () => fixture.findHost(url)) : undefined;
  const findHost = async () => host;
  const target = { url, sessionId: f.attachment.sessionId, ...(notebookId ? { notebookId } : {}) };
  const [, slow, last] = f.notebook.ordered();

  // Run everything through whichever path this marimo supports.
  await runCells(target, f.notebook.ordered().map((c) => ({ id: c.id, code: c.code })), undefined, undefined, findHost);
  await expect.poll(() => f.notebook.cells.get(last!.id)?.output, {
    message: `Pi watcher received the last cell's result after the ${host ? "host" : "legacy"} run`, timeout: 15_000,
  }).toMatchObject({ codeBlocks: expect.arrayContaining([{ source: "2" }]) });
  await expect.poll(() => f.notebook.cells.get(slow!.id)?.console?.map((line) => line.text), {
    message: "the slow cell published its stdout", timeout: 15_000,
  }).toContainEqual(expect.stringContaining("hello"));

  // And an interrupt, which must be accepted (a run of the slow cell is in flight or just ended).
  await runCells(target, [{ id: slow!.id, code: slow!.code }], undefined, undefined, findHost);
  await interruptKernel(target, undefined, undefined, findHost);
  if (host && notebookId) {
    // Pi attaches as an agent: marimo lists it on the notebook.
    const inbox = new PairInbox({ onMessage: () => {}, identity: "pi-marimo-e2e", findHost });
    onTestFinished(() => inbox.dispose());
    inbox.sync([{ serverUrl: url, notebookId, path: file }]);
    try {
      await expect.poll(() => inbox.attachedKeys(), {
        message: "the PairInbox attached through the host API", timeout: 15_000,
      }).toHaveLength(1);
      const res = await fetch(`${host.url}/notebooks/${encodeURIComponent(notebookId)}/events?kinds=attachment`, {
        headers: { Authorization: `Bearer ${host.token}`, Accept: "text/event-stream" },
        signal: AbortSignal.any([fixture.signal, AbortSignal.timeout(15_000)]),
      });
      expect(res.ok).toBe(true);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      const attachments: unknown[] = [];
      const kinds = new Set<string>();
      let snapshotReady = false;
      try {
        while (!snapshotReady) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const event of parser.push(decoder.decode(value, { stream: true }))) {
            if (event.event === "ready") {
              snapshotReady = true;
              break;
            }
            if (event.event) kinds.add(event.event);
            if (event.event === "attachment") attachments.push(JSON.parse(event.data));
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      expect(snapshotReady).toBe(true);
      // marimo honours the `kinds` filter: the snapshot carries attachments only, not cells or outputs.
      expect([...kinds]).toEqual(["attachment"]);
      expect(attachments).toContainEqual(expect.objectContaining({
        attachment: expect.objectContaining({ identity: "pi-marimo-e2e", kind: "agent", name: "Pi" }),
      }));
    } finally { inbox.dispose(); }
  }
  if (host) expect(host.url).toContain("/api/marimo/v1");
}, 180_000);
