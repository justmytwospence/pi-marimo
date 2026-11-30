import { expect, test } from "vitest";
import type { ExecutionRecord } from "../src/core/execution.ts";
import { DEFAULT_OUTPUT_LIMIT, executionOutputCall, formatExecutionReceipt, readExecutionOutput } from "../src/core/execution-receipt.ts";
import { shownMark } from "../src/core/novelty.ts";

function record(overrides: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return {
    version: 1, id: "execution-42", owner: { sessionId: "chat", anchorId: "registration" },
    target: { url: "http://localhost:2718", path: "/w/fit.py", canonicalPath: "/w/fit.py", sessionId: "kernel" },
    kind: "execute", label: "Check residuals", state: "succeeded", startedAt: 1_000, endedAt: 3_000,
    notification: "explicit", delivery: "pending", detached: true, summary: "Python request succeeded.",
    stdout: "", stderr: "", stdoutOmittedBytes: 0, stderrOmittedBytes: 0, errors: [], blocked: [], ...overrides,
  };
}

const scientificOutput = Array.from({ length: 180 }, (_, i) => `window ${i}: mean=${(i / 137.0).toFixed(5)}, residual=-0.01322, Δ=0.0034 🧪\n`).join("");

function occurrences(body: string, value: string): number { return body.split(value).length - 1; }

test("small scientific output is carried verbatim, along with identity, elapsed time and descendant caveat", () => {
  const stdout = "fit μ=0.1276 ± 0.0034\nn=1172\n728 of 1,172 windows were uniform\n";
  const r = record({ stdout });
  const receipt = formatExecutionReceipt(r);
  expect(receipt.content).toContain(`execution-42: Check residuals · succeeded · 2s\n/w/fit.py\n${r.summary}`);
  expect(receipt.content).toContain(`stdout:\n${stdout}`);
  expect(receipt.content).toContain("not every downstream notebook cell");
  expect(receipt.content).toBe(receipt.retainedText);
  expect(receipt.outputView).toEqual({ stream: "stdout", totalRetainedCodePoints: Array.from(stdout).length, previewedCodePoints: Array.from(stdout).length, previewOmittedCodePoints: 0, retentionLossBytes: 0 });
  const running = record({ state: "running", endedAt: undefined });
  expect(formatExecutionReceipt(running, { now: 6_000 }).content).toContain("running · 5s");
  expect(formatExecutionReceipt(running).content).not.toContain("running ·");
});

test("long Unicode stdout previews first 1000 and last 3000 points; exact pages reconstruct all retained evidence", () => {
  const r = record({ stdout: scientificOutput, stdoutOmittedBytes: 251, stderrOmittedBytes: 97 });
  const points = Array.from(scientificOutput);
  const omitted = points.length - DEFAULT_OUTPUT_LIMIT;
  const receipt = formatExecutionReceipt(r);
  expect(receipt.content).toContain(`stdout:\n${points.slice(0, 1_000).join("")}\n[${omitted} retained stdout code points omitted from the middle of this preview]\n${points.slice(-3_000).join("")}`);
  expect(receipt.content).toContain('marimo_execution({"id":"execution-42","view":"output","stream":"stdout","offset":0,"limit":4000})');
  expect(receipt.content).toContain("before drawing conclusions from omitted results");
  expect(receipt.content).toContain("stdout retention loss: 251 earlier bytes omitted (no longer available)");
  expect(receipt.content).toContain("stderr retention loss: 97 earlier bytes omitted (no longer available)");
  expect(receipt.retainedText).toContain(scientificOutput);
  expect(receipt.retainedText).not.toContain("omitted from the middle");
  expect(receipt.content.length).toBeLessThan(receipt.retainedText.length * 0.75);
  expect(receipt.outputView).toEqual({ stream: "stdout", totalRetainedCodePoints: points.length, previewedCodePoints: 4_000, previewOmittedCodePoints: omitted, retentionLossBytes: 251 });
  let offset: number | null = 0;
  const slices: string[] = [];
  do {
    const page = readExecutionOutput(r, "stdout", offset, 199);
    expect(page.totalRetainedCodePoints).toBe(points.length);
    expect(page.retentionLossBytes).toBe(251);
    expect(page.text).not.toContain("\ufffd");
    slices.push(page.text);
    offset = page.nextOffset;
  } while (offset !== null);
  expect(slices.join("")).toBe(scientificOutput);
  expect(receipt.content.length + slices.join("").length).toBeGreaterThan(receipt.retainedText.length);
  expect(readExecutionOutput(r, "stdout", points.length, 1)).toMatchObject({ text: "", nextOffset: null });
  expect(() => readExecutionOutput(r, "stdout", points.length + 1, 1)).toThrow(/offset exceeds/);
});

test("stdout previews do not cap stderr, notebook errors or blocked cell evidence", () => {
  const stderr = "WARNING: sampler diverged\n" + "retained diagnostics\n".repeat(180) + "ValueError: covariance undefined\n";
  const errors = ["First cell failed", "Error traceback: " + "x".repeat(5_000), "Last cell failed"];
  const blocked = ["first_blocked", "x".repeat(1_200), "last_blocked"];
  const receipt = formatExecutionReceipt(record({ stdout: scientificOutput, stderr, errors, blocked, state: "failed" }));
  expect(receipt.content).toContain(`stderr:\n${stderr}`);
  expect(receipt.content).toContain(`New notebook errors:\n${errors.join("\n")}`);
  expect(receipt.content).toContain(`Blocked cells: ${blocked.join(", ")}`);
  expect(receipt.content).toContain("· failed");
});

test("strips only the exact legacy terminal stderr suffix; does not compare scientific values or loosely match", () => {
  const stderr = "  UserWarning: α=0.04\n";
  for (const summary of [`Python execution failed.\n${stderr}`, `Python execution failed.\n${stderr.trim()}`]) {
    const { content, retainedText } = formatExecutionReceipt(record({ summary, stderr, state: "failed" }));
    for (const body of [content, retainedText]) {
      expect(body).toContain("Python execution failed.\nstderr:");
      expect(occurrences(body, stderr.trim())).toBe(1);
    }
  }
  for (const summary of [`Unexpected result\n${stderr.trim()}`, `Operational\n${stderr}α=0.04`, "Operational\nUserWarning: α=0.05", "Operational  UserWarning: α=0.04\n"]) {
    expect(formatExecutionReceipt(record({ summary, stderr, stdout: "α=0.04\n" })).content).toContain(summary);
  }
});

test("completion includes only new stream output and retains earlier evidence for the user", () => {
  const old = record({ state: "running", stdout: "α: 0.01 🧪\n", stderr: "WARNING: initial fit\n" });
  const done = record({ stdout: `${old.stdout}α: 0.0234\n`, stderr: `${old.stderr}WARNING: new stderr\n`, errors: ["error after fit"], blocked: ["reactive child"] });
  const first = formatExecutionReceipt(done);
  expect(first.content).toContain(done.stdout);
  expect(first.content).toContain(done.stderr);
  const completion = formatExecutionReceipt(done, { announced: shownMark(old) });
  expect(completion.content).not.toContain(old.stdout);
  expect(completion.content).not.toContain(old.stderr);
  expect(completion.content).toContain("α: 0.0234");
  expect(completion.content).toContain("WARNING: new stderr");
  expect(completion.content).toContain("error after fit");
  expect(completion.content).toContain("reactive child");
  expect(completion.retainedText).toBe(first.retainedText);
});

test("receipt cautions and new warnings survive with no fresh stdout; terminal outcomes remain distinct", () => {
  const old = record({ state: "running", stdout: "completed 728 windows" });
  for (const state of ["succeeded", "failed", "interrupted", "unknown"] as const) {
    const receipt = formatExecutionReceipt(record({ state, stdout: old.stdout, stderr: "WARNING: model not identified\n", summary: undefined }), { announced: shownMark(old) });
    expect(receipt.content).toContain(`· ${state}`);
    expect(receipt.content).toContain("WARNING: model not identified");
    expect(receipt.content).not.toContain(old.stdout);
    expect(receipt.content.includes("not every downstream notebook cell")).toBe(state === "succeeded");
    expect(receipt.content.includes("Do not retry an unknown outcome automatically.")).toBe(state === "unknown");
  }
  expect(executionOutputCall('id "quoted"', "stderr", 8, 39)).toBe('marimo_execution({"id":"id \\"quoted\\"","view":"output","stream":"stderr","offset":8,"limit":39})');
});
