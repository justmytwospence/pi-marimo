import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareFixedTask, measureContext, parseLegacyState } from "../src/core/context-measure.ts";
import { contextMessage } from "../src/core/context.ts";
import type { ExecutionRecord } from "../src/core/execution.ts";
import { formatExecutionReceipt } from "../src/core/execution-receipt.ts";
import { NotebookState } from "../src/core/notebook.ts";
import { snapshotSections } from "../src/core/render.ts";
import fixture from "./fixtures/context-efficiency.json";

const epoch = Date.parse("2026-08-01T00:00:00Z");
const timestamp = (tick: number) => new Date(epoch + tick * 1000).toISOString();
const at = (tick: number) => epoch + tick * 1000;
const size = (text: string) => Array.from(text).length;
const jsonl = (entries: unknown[]) => entries.map(e => JSON.stringify(e));
const state = (id: string, parentId: string | null, content: string, tick = 0) =>
  ({ type: "custom_message", id, parentId, timestamp: timestamp(tick), customType: "pi-marimo-state", display: false, content });
const reply = (id: string, parentId: string | null, tick = 1, options: { responseId?: string; model?: string; input?: number } = {}) => ({
  type: "message", id, parentId, timestamp: timestamp(tick + 1), message: {
    role: "assistant", provider: "openai", model: options.model ?? "gpt-5.4", timestamp: at(tick),
    responseId: options.responseId, content: [], usage: {
      input: options.input ?? 100, cacheRead: 900, cacheWrite: 0, output: 60,
      cost: { input: .01, cacheRead: .009, cacheWrite: 0, output: .02 },
    },
  },
});
const compact = (id: string, parentId: string, firstKeptEntryId: string) =>
  ({ type: "compaction", id, parentId, firstKeptEntryId, summary: "Summary isn't attributable to the original pi-marimo text.", timestamp: timestamp(10) });

function snapshot(change = 0) {
  const { cells, prompts: _prompts, ...attachment } = fixture.notebook;
  const nb = new NotebookState();
  const { header, notebooks, footer } = snapshotSections([{ attachment, notebook: nb }], { refresh: "prompt" });
  const block = notebooks[0]!;
  const outline = Array.from({ length: cells }, (_, i) => `  x${i} "temperature_normalization_${i}": defines mean_temperature_kelvin_${i}${i === 11 ? ` -- ${change === 0 ? "ERROR setpoint is missing" : `stale (calibration revision ${change})`}` : ""}`);
  return [...header, "", ...block.lines, ...outline, ...footer].join("\n");
}

const execution = fixture.execution;
const stdout = Array.from({ length: execution.rowCount }, (_, i) => execution.rows[i % execution.rows.length]).join("\n");
const record: ExecutionRecord = {
  version: 1, id: "fixture-execution", label: execution.label, state: "failed", kind: "execute",
  owner: { sessionId: "fixture-chat", anchorId: "root" }, target: { ...fixture.notebook, canonicalPath: fixture.notebook.path },
  startedAt: at(0), endedAt: at(1), notification: "automatic", delivery: "delivered", detached: false,
  summary: `Python execution failed.\n${execution.warning}`, stdout, stderr: execution.warning,
  stdoutOmittedBytes: 1337, stderrOmittedBytes: 0, errors: [execution.error], blocked: [execution.blocked],
};
const desc = `${record.id}: ${record.label} · ${record.state}\n${record.target.canonicalPath}\n${record.summary}\nNew notebook errors:\n${execution.error}\nBlocked cells: ${execution.blocked}`;
const originalReceipt = `${desc}\nstdout (${record.stdoutOmittedBytes} earlier bytes omitted):\n${stdout}\nstderr:\n${execution.warning}`;
const toolResult = (id: string, parentId: string | null, text: string, details?: unknown) => ({
  type: "message", id, parentId, timestamp: timestamp(0),
  message: { role: "toolResult", toolName: "marimo_execute", content: [{ type: "text", text }], details },
});

describe("offline context attribution", () => {
  it("replays legacy frames through the production ancestry encoder and cuts realistic state characters by at least half", () => {
    const entries = Array.from({ length: fixture.notebook.prompts }, (_, i) => [
      state(`s${i}`, i === 0 ? null : `a${i - 1}`, snapshot(i), i * 2), reply(`a${i}`, `s${i}`, i * 2 + 1),
    ]).flat();
    const report = measureContext([jsonl(entries)]);
    expect(report.skipped.unsupported.legacyState).toBe(0);
    expect(report.characters.emitted.zeroDetail).toBeLessThan(report.characters.emitted.original / 2);
    expect(report.characters.requestReads.zeroDetail).toBeGreaterThan(report.characters.emitted.zeroDetail);
    expect(report.overall.assistantResponses).toBe(fixture.notebook.prompts);
    expect(report.approximateTokensAtFourCharacters.requestReads.original).toBe(report.characters.requestReads.original / 4);
  });

  it("follows parents rather than file order, excludes sibling text and deduplicates fork copies by response id", () => {
    const base = snapshot(), unrelated = "unrecognized state sibling";
    const shared = [state("state", null, base), reply("common", "state", 1, { responseId: "provider-common" })];
    const original = [...shared, state("abandoned", "common", unrelated, 2), reply("sibling", "abandoned", 3), reply("continued", "common", 4)];
    const fork = [shared[0], reply("remapped", "state", 1, { responseId: "provider-common" }), reply("fork", "remapped", 5, { model: "gpt-5.5" })];
    // Supply the assistant entries before the ancestors to test link traversal.
    const report = measureContext([jsonl(original.reverse()), jsonl(fork.reverse()), jsonl(fork)]);
    expect(report.overall.assistantResponses).toBe(4);
    expect(report.skipped.duplicateResponses).toBe(3);
    expect(report.characters.requestReads.original).toBe(4 * size(base) + size(unrelated));
    expect(report.characters.emitted.original).toBe(size(base) + size(unrelated));
    expect(report.skipped.unsupported.legacyState).toBe(1);
    expect(report.models.map(m => [m.model, m.totals.assistantResponses])).toEqual([["gpt-5.4", 3], ["gpt-5.5", 1]]);
  });

  it("honors kept ancestry and emits a fresh production baseline when only a delta survives", () => {
    const base = snapshot(), changed = snapshot(1), later = snapshot(2);
    const tree = [state("base", null, base), reply("first", "base"), state("delta", "first", changed, 2),
      compact("pruned", "delta", "delta"), reply("post", "pruned", 11), state("baseline", "post", later, 12), reply("later", "baseline", 13),
      compact("kept", "delta", "base"), reply("keep-post", "kept", 11),
      compact("clear", "delta", "clear"), reply("clear-post", "clear", 11)];
    const baseline = contextMessage(parseLegacyState(base)!, [], "changes")!;
    const delta = contextMessage(parseLegacyState(changed)!, [{ type: "custom_message", customType: "pi-marimo-state", ...baseline }], "changes")!;
    expect(delta.details.context.kind).toBe("delta");
    const fresh = contextMessage(parseLegacyState(later)!, [], "changes")!;
    const report = measureContext([jsonl(tree)], { since: at(11), until: at(14) });
    expect(report.characters.emitted.zeroDetail).toBe(size(fresh.content));
    expect(report.characters.requestReads.original).toBe(size(base) + 3 * size(changed) + size(later));
    expect(report.characters.requestReads.zeroDetail).toBe(size(baseline.content) + 3 * size(delta.content) + size(fresh.content));
    expect(report.overall.assistantResponses).toBe(4);
  });

  it("adds one read per visible later request, without pricing output or changing recorded usage", () => {
    const content = snapshot();
    const entries = [state("root", null, content), ...Array.from({ length: 100 }, (_, i) => reply(`r${i}`, i === 0 ? "root" : `r${i - 1}`, i + 1))];
    const report = measureContext([jsonl(entries)], { since: at(1), until: at(101), pricingThresholds: () => [999] });
    expect(report.characters.emitted.original).toBe(0);
    expect(report.characters.requestReads.original).toBe(100 * size(content));
    expect(report.overall.recordedUsage).toEqual({ input: 10000, cacheRead: 90000, cacheWrite: 0, output: 6000 });
    expect(report.overall.linearApiPriceEquivalentUsd.original).toBeCloseTo(100 * size(content) / 4 * .019 / 1000, 9);
    expect(report.pricingTierScenarios[0]).toMatchObject({ requestsObserved: 100, originalAbove: 100 });
    expect(report.assumptions.price).toContain("No output, changed cache behavior, tier repricing, billing or subscription allowance claim");
  });

  it("charges exact omitted retained detail and its scaffolding, not bytes already lost to retention", () => {
    const history = [toolResult("receipt", null, originalReceipt, record), reply("first", "receipt"), reply("second", "first", 2)];
    const report = measureContext([jsonl(history)], { pricingThresholds: () => [999] });
    const preview = formatExecutionReceipt(record);
    expect(preview.content).toContain(execution.error);
    expect(preview.content).toContain(execution.warning);
    expect(report.characters.emitted.zeroDetail).toBe(size(preview.content));
    expect(report.characters.emitted.zeroDetail).toBeLessThan(size(originalReceipt) * .75);
    const omitted = size(stdout) - 4000;
    const fetch = report.detailFetch.modeledFetchEmittedCharacters;
    expect(report.detailFetch).toMatchObject({ previewedReceipts: 1, omittedRetainedCodePoints: omitted,
      receiptRetentionLossBytes: 1337, modeledFetchToolCalls: Math.ceil(omitted / 4000) });
    expect(fetch).toBeGreaterThan(omitted);
    expect(report.characters.emitted.allDetail).toBe(size(preview.content) + fetch);
    expect(report.characters.requestReads.allDetail).toBe(report.characters.emitted.allDetail * 2);
    expect(report.characters.requestReads.zeroDetail).toBe(report.characters.emitted.zeroDetail * 2);
    expect(report.overall.linearApiPriceEquivalentUsd.allDetail).toBeGreaterThan(report.overall.linearApiPriceEquivalentUsd.zeroDetail);
    expect(report.pricingTierScenarios[0]).toMatchObject({ zeroDetailCrossDown: 2, allDetailCrossDown: 0 });
    expect(report.overall.assistantResponses).toBe(2);
  });

  it("replays legacy completion only with matching branch-local retained records", () => {
    const tail = Array.from(stdout).slice(-4096).join("");
    const loss = record.stdoutOmittedBytes + Buffer.byteLength(stdout) - Buffer.byteLength(tail);
    const legacyCaveat = "A native CLI success confirms only its Python request, not every downstream notebook cell. Other work in the same kernel may still be busy; inspect new notebook errors/blocked cells before continuing. Do not retry an unknown outcome automatically.";
    const text = `${record.id}: ${record.state}\n\n${desc}\nstdout (${loss} earlier bytes omitted):\n${tail}\nstderr:\n${execution.warning}\n\n${legacyCaveat}`;
    const saved = { type: "custom", id: "saved", parentId: null, customType: "pi-marimo-execution", data: { version: 1, kind: "snapshot", record }, timestamp: timestamp(0) };
    const done = { ...state("done", "saved", text), customType: "pi-marimo-completion", details: { version: 2, executions: [{ id: record.id }] } };
    const other = { ...done, id: "other", parentId: null };
    const report = measureContext([jsonl([saved, done, other])]);
    expect(report.skipped.unsupported.legacyCompletion).toBe(1);
    expect(report.detailFetch.previewedReceipts).toBe(1);
    expect(report.characters.emitted.zeroDetail).toBe(size(text) + size(`${record.id}: ${record.state}\n\n${formatExecutionReceipt(record).content}`));
  });

  it("keeps unsupported legacy content visible, ignores hidden metadata, and does not guess edited/broken ancestry", () => {
    const baseline = snapshot();
    const conflict = toolResult("conflict", "unknown", execution.conflict, { retainedTextPrivate: "x".repeat(10_000) });
    const report = measureContext([[...jsonl([state("first", null, baseline), state("unknown", "first", "<marimo-notebook/>", 1), conflict,
      reply("unmodified", "conflict", 2), { type: "context_edit", id: "edit", parentId: "conflict", targetId: "first", replacement: null, timestamp: timestamp(3) },
      reply("edited", "edit", 4), reply("missing", "does-not-exist", 4), compact("bound", "edit", "bound"), reply("reset", "bound", 11)]), "{bad json"]]);
    expect(report.skipped).toMatchObject({ invalidJsonLines: 1, unreachableEntries: 1, missingRequestAncestry: 1, contextEditedRequests: 1,
      unsupported: { legacyState: 1, legacyExecution: 1, contextEdit: 1 } });
    expect(report.overall.assistantResponses).toBe(4);
    expect(report.overall.requestsAttributed).toBe(2);
    expect(report.characters.requestReads.original).toBe(size(baseline) + size("<marimo-notebook/>") + size(execution.conflict));
  });

  it("runs the strip-only Node CLI on explicit inputs without printing the underlying transcript", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-marimo-context-measure-"));
    try {
      const path = join(dir, "synthetic.jsonl");
      writeFileSync(path, jsonl([toolResult("receipt", null, originalReceipt, record), reply("historical", "receipt")]).join("\n"));
      const output = execFileSync(process.execPath, ["--experimental-strip-types", "scripts/measure-context.ts", "--session", path,
        "--since", timestamp(0), "--until", timestamp(2), "--json"], { encoding: "utf8" });
      const report = JSON.parse(output) as ReturnType<typeof measureContext>;
      expect(report.overall.assistantResponses).toBe(1);
      expect(report.detailFetch.previewedReceipts).toBe(1);
      expect(report.pricingTierScenarios[0]).toMatchObject({ provider: "openai", inputTokensAbove: 272000, requestsObserved: 1 });
      expect(output).not.toContain(execution.warning);
      expect(output).not.toContain(path);
    } finally { rmSync(dir, { recursive: true }); }
  });

  it("counts the controlled old and bounded task helper calls separately from any historical model steps", () => {
    const modelSteps = compareFixedTask(fixture.fixedTask.before as Parameters<typeof compareFixedTask>[0], fixture.fixedTask.after as Parameters<typeof compareFixedTask>[1]);
    expect(modelSteps).toEqual({ before: { mainModelRequests: 5, mainToolCalls: 4, helperToolCalls: 0, totalToolCalls: 4 },
      after: { mainModelRequests: 3, mainToolCalls: 2, helperToolCalls: 2, totalToolCalls: 4 } });
    expect(measureContext([jsonl([reply("historical", null)])]).overall.assistantResponses).toBe(1);
  });
});
