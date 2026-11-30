import { describe, expect, test } from "vitest";
import { applyContextPatch, captureContext, CONTEXT_MESSAGE_TYPE, contextMessage, diffContext, type ContextFrame, type ContextMessage, type ContextPatch } from "../src/core/context.js";
import { NotebookState } from "../src/core/notebook.js";
import { snapshotNotebookKey, snapshotSections, type SnapshotEntry } from "../src/core/render.js";

const target = { url: "http://localhost:2718", path: "/work/calibration.py", sessionId: "calibration-session" };
const options = { refresh: "prompt", runningTime: "started" } as const;

function notebook(count = 100): NotebookState {
  const nb = new NotebookState();
  const ids = Array.from({ length: count }, (_, i) => `c${i}`);
  const names = ids.map((_, i) => `calibration_batch_${i}`);
  nb.apply("kernel-ready", {
    cell_ids: ids, names, configs: [],
    codes: names.map((name, i) => `${name} = ${((i + 3.72) / 67).toFixed(5)}`),
  });
  return nb;
}

function frame(nb: NotebookState, otherNote = "", executionNote = ""): ContextFrame {
  return captureContext(snapshotSections([{ notebook: nb, attachment: target }], options), otherNote, executionNote);
}

function entry(message: ContextMessage, id = "p1") {
  return { type: "custom_message", customType: CONTEXT_MESSAGE_TYPE, display: false, id, ...message };
}

function baseline(state: ContextFrame) {
  return entry(contextMessage(state, [], "changes")!);
}

function roundTrip(previous: ContextFrame, next: ContextFrame): ContextPatch {
  const patch = JSON.parse(JSON.stringify(diffContext(previous, next))) as ContextPatch;
  expect(applyContextPatch(previous, patch)).toEqual(next);
  return patch;
}

function roundTripMessage(previous: ContextFrame | undefined, message: ContextMessage): ContextFrame {
  const { frame, kind, baseDigest, resultDigest } = message.details.context;
  expect(resultDigest).toBe(frame.digest);
  if (kind === "baseline") {
    expect(baseDigest).toBeNull();
    return frame;
  }
  expect(previous?.digest).toBe(baseDigest);
  return applyContextPatch(previous!, diffContext(previous!, frame));
}

function putError(nb: NotebookState, id: string) {
  nb.apply("cell-op", { cell_id: id, status: "idle", output: {
    channel: "marimo-error", data: [{ type: "exception", exception_type: "ValueError", msg: "fit covariance singular (batch 17)" }],
  } });
}

describe("structured context patches", () => {
  test("uses one non-overlapping common-prefix/suffix range per block", () => {
    const previous = frame(notebook());
    const lines = previous.notebooks[0]!.lines;
    const repeated = lines[25]!;
    const next = captureContext({ ...previous, notebooks: [{ ...previous.notebooks[0]!, lines: [
      ...lines.slice(0, 25), repeated, repeated, ...lines.slice(25, 70), "new calibration observation", ...lines.slice(71),
    ] }] });
    const patch = roundTrip(previous, next);
    expect(patch.changed).toEqual([{ key: previous.notebooks[0]!.key, start: 26, deleteCount: 45, lines: next.notebooks[0]!.lines.slice(26, 73) }]);
    expect(roundTrip(next, previous).changed[0]).toMatchObject({ start: 26, deleteCount: 47 });
    expect(roundTrip(previous, previous).changed).toEqual([]);
  });

  test("additions, removals, new sessions, and order changes preserve exact identity and order", () => {
    const a = { notebook: notebook(), attachment: target, full: true };
    const b = { ...a, attachment: { ...target, url: "http://localhost:4721" } };
    const c = { ...a, attachment: { ...target, path: "/separate/calibration.py" } };
    const d = { ...a, attachment: { ...target, sessionId: "reconnected-kernel" } };
    const capture = (...entries: SnapshotEntry[]) => captureContext(snapshotSections(entries, options));
    const [aKey, bKey, cKey, dKey] = [a, b, c, d].map(({ attachment }) => snapshotNotebookKey(attachment));
    expect(new Set([aKey, bKey, cKey, dKey]).size).toBe(4);
    const previous = capture(a, b, c);
    const next = capture(b, d, a);
    const patch = roundTrip(previous, next);
    expect(patch.removed).toEqual([cKey]);
    expect(patch.added).toEqual([next.notebooks[1]]);
    expect(patch.changed.map(({ key }) => key)).toEqual([bKey, aKey]);
    expect(patch.order).toEqual([bKey, dKey, aKey]);
    const delta = contextMessage(next, [baseline(previous)], "changes")!;
    expect(delta.details.context.kind).toBe("delta");
    expect(delta.content).toContain("Notebook removed from this snapshot: === /separate/calibration.py");
    expect(delta.content).toContain("Notebook added: === /work/calibration.py (also followed; http://localhost:2718, session reconnected-kernel)");
    expect(delta.content).toContain("New notebook order:\n1. === /work/calibration.py (current; http://localhost:4721");
    const replacement = capture(d, b, c);
    const swap = roundTrip(previous, replacement);
    expect(swap.removed).toEqual([aKey]);
    expect(swap.added).toEqual([replacement.notebooks[0]]);
  });

  test("handles full-to-outline transitions including the header", () => {
    const a = { notebook: notebook(), attachment: target };
    const b = { notebook: notebook(12), attachment: { ...target, path: "/work/residuals.py" } };
    const previous = captureContext(snapshotSections([a, { ...b, full: true }], options));
    const next = captureContext(snapshotSections([a, { ...b, full: false }], options));
    const patch = roundTrip(previous, next);
    expect(patch.header?.join("\n")).toContain("the others are outlines");
    expect(patch.changed).toEqual([{ key: snapshotNotebookKey(b.attachment), start: 3, deleteCount: 12, lines: ["  … 12 more cells"] }]);
    const message = contextMessage(next, [baseline(previous)], "changes")!;
    expect(message.details.context.kind).toBe("delta");
    expect(message.content).toContain("Outline header updated:");
    expect(message.content).toContain("+   … 12 more cells");
  });

  test("cleared errors, stale inputs, widget values and Lens selections are old lines, not current facts", () => {
    const nb = notebook();
    putError(nb, "c0");
    nb.apply("cell-op", { cell_id: "c1", stale_inputs: true });
    nb.setUserValue("c2", "slider-2", "Calibration window", 7);
    nb.apply("model-lifecycle", { model_id: "lens", message: { method: "open", state: {
      _lens_id: "residuals", _state: { revision: 1, nextLabel: "S2", currentSelectionId: "spike", selections: [
        { id: "spike", label: "S1", note: "Explain this residual", target: { kind: "notebook", cellIds: ["c3"] } },
      ], history: [] },
    } } });
    const previous = frame(nb, "Other: diagnostics.py", "Active: checking residuals");
    nb.apply("cell-op", { cell_id: "c0", status: "queued" });
    nb.apply("cell-op", { cell_id: "c0", status: "idle" });
    nb.apply("cell-op", { cell_id: "c1", stale_inputs: false });
    nb.markPrompt();
    nb.apply("model-lifecycle", { model_id: "lens", message: { method: "close" } });
    const next = frame(nb);
    expect(roundTrip(previous, next)).toMatchObject({ otherNote: "", executionNote: "" });
    const update = contextMessage(next, [baseline(previous)], "changes")!;
    expect(update.details.context.kind).toBe("delta");
    for (const evidence of [/ERROR ValueError: fit covariance singular/, /-- stale/, /the user set "Calibration window" to 7/, /Lens: 1 open selection/, /Explain this residual/]) {
      expect(update.content.split("\n").filter((line) => evidence.test(line))).toEqual([expect.stringMatching(/^- /u)]);
    }
    expect(update.content).toContain("+ Kernel: idle.");
    expect(update.content).toContain("Other-open-notebook note cleared.\nExecution-state note cleared.");
    expect(update.content).toContain("unchanged state remains in force");
    expect(update.content).toContain("not updated during the turn");
    expect(update.content.endsWith("</marimo_notebook_state>")).toBe(true);
  });

  test("bad versions, digests, ranges, and incomplete orders cannot be replayed", () => {
    const nb = notebook();
    const previous = frame(nb);
    nb.apply("cell-op", { cell_id: "c30", stale_inputs: true });
    const next = frame(nb);
    const patch = roundTrip(previous, next);
    for (const invalid of [
      { ...patch, version: 2 },
      { ...patch, baseDigest: "0".repeat(64) },
      { ...patch, resultDigest: "0".repeat(64) },
      { ...patch, order: [] },
      { ...patch, order: [previous.notebooks[0]!.key, previous.notebooks[0]!.key] },
      { ...patch, removed: [previous.notebooks[0]!.key] },
      { ...patch, added: [previous.notebooks[0]!] },
      { ...patch, changed: [...patch.changed, ...patch.changed] },
      ...[{ start: -1 }, { start: 999 }, { start: 2.4 }, { deleteCount: -1 }, { deleteCount: 999 }, { lines: [5] }]
        .map((replacement) => ({ ...patch, changed: [{ ...patch.changed[0], ...replacement }] })),
    ]) expect(() => applyContextPatch(previous, invalid as ContextPatch)).toThrow(/Invalid context patch/);
    expect(() => applyContextPatch({ ...previous, executionNote: "tampered" }, patch)).toThrow(/base digest/);
    expect(roundTrip(previous, next)).toEqual(patch);
  });
});

describe("append-only context messages", () => {
  test("deduplicates identical frames and advancing running time", () => {
    const nb = notebook();
    nb.apply("cell-op", { cell_id: "c0", status: "running", timestamp: 474.62 });
    const entries = [{ notebook: nb, attachment: target }];
    const first = captureContext(snapshotSections(entries, { ...options, now: 488_000 }));
    const later = captureContext(snapshotSections(entries, { ...options, now: 582_000 }));
    expect(first.notebooks[0]?.lines.join("\n")).toContain("RUNNING since 1970-01-01T00:07:54.620Z");
    expect(later).toEqual(first);
    expect(first.digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(contextMessage(later, [baseline(first)], "changes")).toBeUndefined();
    expect(contextMessage(later, [baseline(first)], "full")).toBeUndefined();
  });

  test("uses a baseline for full mode and when a delta would be no smaller", () => {
    const nb = notebook(1);
    const previous = frame(nb);
    const next = frame(notebook(1), "", "active execution");
    expect(contextMessage(next, [baseline(previous)], "full")).toEqual(contextMessage(next, [], "full"));
    const opposite = frame(notebook(100), "", "active execution");
    const allChanged = captureContext({ ...opposite, notebooks: opposite.notebooks.map(({ key, lines }) => ({ key, lines: lines.map((line) => `${line} changed`) })) });
    const update = contextMessage(allChanged, [baseline(opposite)], "changes");
    expect(update).toEqual(contextMessage(allChanged, [], "changes"));
  });

  test("the last notebook goes away explicitly, but a new empty session needs no state", () => {
    const previous = frame(notebook());
    const next = captureContext(snapshotSections([], options));
    expect(contextMessage(next, [], "changes")).toBeUndefined();
    expect(roundTrip(previous, next).removed).toEqual([previous.notebooks[0]!.key]);
    const update = contextMessage(next, [baseline(previous)], "changes")!;
    expect(update.content).toMatch(/Notebook removed from this snapshot: .*\/work\/calibration.py|No notebooks are represented/u);
    expect(update.content).toContain('<marimo_notebook_state notebooks="0">');
    expect(contextMessage(next, [baseline(previous), entry(update, "p2")], "changes")).toBeUndefined();
  });

  test("a valid baseline must survive compaction; metadata on deltas alone is not enough", () => {
    const nb = notebook();
    const a = frame(nb);
    const root = baseline(a);
    nb.apply("cell-op", { cell_id: "c4", stale_inputs: true });
    const b = frame(nb);
    const update = entry(contextMessage(b, [root], "changes")!, "p2");
    expect(update.details.context.kind).toBe("delta");
    const compaction = { type: "compaction" };
    expect(contextMessage(b, [compaction, root, update], "changes")).toBeUndefined();
    expect(contextMessage(b, [compaction, update], "changes")).toEqual(contextMessage(b, [], "changes"));
    expect(contextMessage(b, [compaction], "changes")).toEqual(contextMessage(b, [], "changes"));
  });

  test("reload/fork replay is independent of IDs and never consults abandoned siblings", () => {
    const nb = notebook();
    const a = frame(nb, "original note");
    const root = baseline(a);
    const b = frame(nb, "visible branch note");
    const c = frame(nb, "abandoned branch note");
    const update = entry(contextMessage(b, [root], "changes")!, "left");
    const sibling = entry(contextMessage(c, [root], "changes")!, "right");
    const reloaded = JSON.parse(JSON.stringify([root, { type: "message" }, update]));
    expect(contextMessage(b, reloaded, "changes")).toBeUndefined();
    const fork = reloaded.map((value: object, i: number) => ({ ...value, id: `fork-${i}` }));
    expect(contextMessage(b, fork, "changes")).toBeUndefined();
    expect(contextMessage(c, fork, "changes")?.details.context.baseDigest).toBe(b.digest);
    expect(contextMessage(c, [root, sibling], "changes")).toBeUndefined();
    expect(contextMessage(b, [sibling, update], "changes")).toEqual(contextMessage(b, [], "changes"));
  });

  test("broken metadata, legacy entries, and a changed or omitted visible baseline cause a fresh baseline", () => {
    const nb = notebook();
    const a = frame(nb);
    const root = baseline(a);
    const b = frame(nb, "other notebook");
    const latest = entry(contextMessage(b, [root], "changes")!, "p2");
    expect(latest.details.context.kind).toBe("delta");
    const meta = latest.details.context;
    const compactCopy = contextMessage(b, [], "changes");
    for (const unusable of [
      { ...latest, details: undefined },
      { ...latest, details: { context: { ...meta, version: 2 } } },
      { ...latest, details: { context: { ...meta, kind: "garbage" } } },
      { ...latest, details: { context: { ...meta, baseDigest: "0".repeat(64) } } },
      { ...latest, details: { context: { ...meta, resultDigest: "0".repeat(64) } } },
      { ...latest, details: { context: { ...meta, frame: { ...b, executionNote: "tampered" } } } },
      { ...latest, details: { context: { ...meta, frame: { ...b, notebooks: [{ key: "bad", lines: [123] }] } } } },
      { ...latest, content: `${latest.content}\nadditional text` },
    ]) expect(contextMessage(b, [root, unusable], "changes")).toEqual(compactCopy);
    for (const replacement of [null, { content: "shortened by another extension" }]) {
      expect(contextMessage(b, [root, latest, { type: "context_edit", targetId: root.id, replacement }], "changes")).toEqual(compactCopy);
    }
    expect(contextMessage(b, [root, latest, { type: "context_edit", targetId: root.id, replacement: { content: root.content } }], "changes")).toBeUndefined();
  });

  test("oversized metadata is not accepted even with a valid digest", () => {
    const nb = notebook(1);
    const entries = Array.from({ length: 33 }, (_, i) => ({ notebook: nb, attachment: { ...target, path: `/work/n${i}.py` } }));
    const tooMany = captureContext(snapshotSections(entries, options));
    const tooManyBytes = frame(nb, "λ".repeat(540_000));
    for (const state of [tooMany, tooManyBytes]) {
      const first = baseline(state);
      expect(contextMessage(state, [first], "changes")?.details.context.kind).toBe("baseline");
    }
    const shrunk = captureContext(snapshotSections(entries.slice(0, 32), options));
    const sizeFallback = contextMessage(tooMany, [baseline(shrunk)], "changes")!;
    expect(sizeFallback.details.context.kind).toBe("baseline");
  });

  test("100 cells, 20 prompts: at least 50% fewer state characters with exact reconstruction", () => {
    const nb = notebook();
    const entries: ReturnType<typeof entry>[] = [];
    let rebuilt: ContextFrame | undefined;
    let originalChars = 0, changeChars = 0;
    for (let i = 0; i < 20; i++) {
      nb.apply("cell-op", { cell_id: `c${i + 10}`, stale_inputs: true });
      const next = frame(nb);
      const message = contextMessage(next, entries, "changes")!;
      const full = contextMessage(next, [], "full")!;
      expect(message.details.context.kind).toBe(i === 0 ? "baseline" : "delta");
      expect(message.content.length).toBeLessThanOrEqual(full.content.length);
      rebuilt = roundTripMessage(rebuilt, message);
      expect(rebuilt).toEqual(next);
      originalChars += full.content.length;
      changeChars += message.content.length;
      entries.push(entry(message, `p${i + 1}`));
    }
    expect(changeChars / originalChars).toBeLessThan(0.5);
  });
});
