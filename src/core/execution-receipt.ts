// Keep the model receipt and the user's retained evidence separate.
import type { ExecutionRecord } from "./execution.ts";
import { unseenText, type ShownMark } from "./novelty.ts";

export const DEFAULT_OUTPUT_LIMIT = 4_000;
export const MAX_OUTPUT_LIMIT = 16_384;
export type OutputStream = "stdout" | "stderr";

/** All lengths/offsets are Unicode code points, except retention loss, which is bytes. */
export interface OutputView {
  stream: "stdout";
  totalRetainedCodePoints: number;
  previewedCodePoints: number;
  /** Middle omitted from this preview only, excluding any previously announced prefix. */
  previewOmittedCodePoints: number;
  retentionLossBytes: number;
}

export interface OutputPage {
  stream: OutputStream;
  offset: number;
  totalRetainedCodePoints: number;
  retentionLossBytes: number;
  nextOffset: number | null;
  text: string;
}

interface ReceiptOptions {
  /** Prior announced availability; only completions omit the announced prefix. */
  announced?: ShownMark;
  /** Optional clock input for active executions. Terminal receipts use endedAt. */
  now?: number;
  notice?: string;
}

const descendantCaveat = "A native CLI success confirms only its Python request, not every downstream notebook cell. Other work in the same kernel may still be busy; inspect new notebook errors/blocked cells before continuing.";
const unknownCaveat = "Do not retry an unknown outcome automatically.";
const legacyCloseSummaries = [
  "Python request succeeded; notebook descendants may still be running or have errors.",
  "Python execution was interrupted.",
  "Python execution failed.",
  "Execution outcome unknown. Inspect the notebook; do not retry automatically.",
];

function operationalSummary(r: ExecutionRecord): string {
  const summary = r.summary ?? "";
  if (!r.stderr) return summary;
  const suffix = `\n${r.stderr}`;
  if (summary.endsWith(suffix)) return summary.slice(0, -suffix.length);
  // The old CLI close handler appended stderr.trim() after one of these exact
  // fixed sentences. Don't apply trim-based or line-by-line matching elsewhere.
  const stderr = r.stderr.trim();
  return legacyCloseSummaries.find(prefix => stderr && summary === `${prefix}\n${stderr}`) ?? summary;
}

function streamSection(name: OutputStream, text: string, omitted: number): string {
  const loss = omitted ? `${name} retention loss: ${omitted} earlier bytes omitted (no longer available).` : "";
  return [loss, text ? `${name}:\n${text}` : ""].filter(Boolean).join("\n");
}

export function executionOutputCall(id: string, stream: OutputStream, offset = 0, limit = DEFAULT_OUTPUT_LIMIT): string {
  return `marimo_execution(${JSON.stringify({ id, view: "output", stream, offset, limit })})`;
}

export function readExecutionOutput(r: ExecutionRecord, stream: OutputStream, offset: number, limit: number): OutputPage {
  const points = Array.from(r[stream]);
  if (offset > points.length) throw new Error(`offset exceeds the retained ${stream} length (${points.length} Unicode code points).`);
  const end = Math.min(offset + limit, points.length);
  return { stream, offset, totalRetainedCodePoints: points.length, retentionLossBytes: r[`${stream}OmittedBytes`], nextOffset: end < points.length ? end : null, text: points.slice(offset, end).join("") };
}

export function formatExecutionReceipt(r: ExecutionRecord, options: ReceiptOptions = {}): { content: string; retainedText: string; outputView: OutputView } {
  const { announced, now, notice } = options;
  const end = r.endedAt ?? (r.state === "starting" || r.state === "running" || r.state === "reconnecting" ? now : undefined);
  const duration = end !== undefined && end >= r.startedAt ? ` · ${Math.floor((end - r.startedAt) / 1_000)}s` : "";
  const heading = `${r.id}: ${r.label} · ${r.state}${duration}\n${r.target.canonicalPath}`;
  const errors = r.errors.length ? `New notebook errors:\n${r.errors.join("\n")}` : "";
  const blocked = r.blocked.length ? `Blocked cells: ${r.blocked.join(", ")}` : "";
  const evidence = [heading, operationalSummary(r), errors, blocked];
  const warnings = [r.kind === "execute" && r.state === "succeeded" ? descendantCaveat : "", r.state === "unknown" ? unknownCaveat : "", notice];
  const stdout = announced ? unseenText(r.stdout, r.stdoutOmittedBytes, announced.stdoutBytes) : r.stdout;
  const stderr = announced ? unseenText(r.stderr, r.stderrOmittedBytes, announced.stderrBytes) : r.stderr;
  const points = Array.from(stdout);
  const omitted = Math.max(0, points.length - DEFAULT_OUTPUT_LIMIT);
  const preview = omitted
    ? `${points.slice(0, 1_000).join("")}\n[${omitted} retained stdout code points omitted from the middle of this preview]\n${points.slice(-3_000).join("")}`
    : stdout;
  const retrieval = omitted
    ? `Inspect retained stdout with ${executionOutputCall(r.id, "stdout")} and follow nextOffset before drawing conclusions from omitted results.` : "";
  const body = (out: string, err: string, detail?: string) => [...evidence,
    streamSection("stdout", out, r.stdoutOmittedBytes), streamSection("stderr", err, r.stderrOmittedBytes), detail, ...warnings].filter(Boolean).join("\n");
  return {
    content: body(preview, stderr, retrieval),
    retainedText: body(r.stdout, r.stderr),
    outputView: { stream: "stdout", totalRetainedCodePoints: stdout === r.stdout ? points.length : Array.from(r.stdout).length,
      previewedCodePoints: points.length - omitted, previewOmittedCodePoints: omitted, retentionLossBytes: r.stdoutOmittedBytes },
  };
}
