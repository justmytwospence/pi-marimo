// Append-only notebook state. This protocol describes an observed outline; it
// never carries execution authority or mutates a notebook.

import { createHash } from "node:crypto";
import type { Attachment, SnapshotNotebookBlock, SnapshotSections } from "./render.ts";

export const CONTEXT_MESSAGE_TYPE = "pi-marimo-state";
export const STATE_TAG = "marimo_notebook_state";

/** The captured kernel identity, not a display name or a CLI selector alias. */
export function snapshotNotebookKey(attachment: Pick<Attachment, "url" | "path" | "sessionId">): string {
  return JSON.stringify([attachment.url, attachment.path, attachment.sessionId]);
}

const VERSION = 1;
const MAX_NOTEBOOKS = 32;
const MAX_TEXT_BYTES = 1024 * 1024;

export type ContextMode = "changes" | "full";

export interface ContextFrame extends SnapshotSections {
  version: 1;
  otherNote: string;
  executionNote: string;
  digest: string;
}

interface LineRange {
  /** Zero-based index in the previous block. */
  start: number;
  deleteCount: number;
  lines: string[];
}

export interface ContextPatch {
  version: 1;
  baseDigest: string;
  resultDigest: string;
  removed: string[];
  added: SnapshotNotebookBlock[];
  changed: (LineRange & { key: string })[];
  /** Absent when removing blocks and appending additions gives the right order. */
  order?: string[];
  header?: string[];
  footer?: string[];
  /** Undefined leaves a note alone; the empty string clears it. */
  otherNote?: string;
  executionNote?: string;
}

export type ContextMetadata = { version: 1; resultDigest: string; frame: ContextFrame } & (
  { kind: "baseline"; baseDigest: null } | { kind: "delta"; baseDigest: string }
);

export interface ContextMessage {
  content: string;
  details: { context: ContextMetadata };
}

/** A structural subset of Pi session entries; callers supply visible ancestry only. */
export interface ContextEntry {
  type?: string;
  id?: string;
  customType?: string;
  content?: unknown;
  details?: unknown;
  targetId?: string;
  replacement?: unknown;
}

function digest({ header, notebooks, footer, otherNote, executionNote }: Omit<ContextFrame, "digest">): string {
  // Fixed positions keep serialization stable even when objects were persisted
  // by a writer that put their properties in a different order.
  const json = JSON.stringify([VERSION, header, notebooks.map(({ key, lines }) => [key, lines]), footer, otherNote, executionNote]);
  return createHash("sha256").update(json).digest("hex");
}

/** Use snapshotSections with refresh: "prompt" and runningTime: "started" for automatic context. */
export function captureContext(sections: SnapshotSections, otherNote = "", executionNote = ""): ContextFrame {
  const frame: Omit<ContextFrame, "digest"> = {
    version: VERSION,
    header: [...sections.header],
    notebooks: sections.notebooks.map(({ key, lines }) => ({ key, lines: [...lines] })),
    footer: [...sections.footer],
    otherNote,
    executionNote,
  };
  return { ...frame, digest: digest(frame) };
}

const equalLines = (a: string[], b: string[]): boolean => a.length === b.length && a.every((line, i) => line === b[i]);
const keys = (blocks: SnapshotNotebookBlock[]): string[] => blocks.map(({ key }) => key);

function lineRange(previous: string[], next: string[]): LineRange | undefined {
  const shared = Math.min(previous.length, next.length);
  let start = 0;
  while (start < shared && previous[start] === next[start]) start++;
  if (start === previous.length && start === next.length) return undefined;
  let suffix = 0;
  while (start + suffix < shared && previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
  return { start, deleteCount: previous.length - start - suffix, lines: next.slice(start, next.length - suffix) };
}

export function diffContext(previous: ContextFrame, next: ContextFrame): ContextPatch {
  const old = new Map(previous.notebooks.map((block) => [block.key, block]));
  const patch: ContextPatch = {
    version: VERSION, baseDigest: previous.digest, resultDigest: next.digest,
    removed: [], added: [], changed: [],
  };
  for (const { key, lines } of next.notebooks) {
    const before = old.get(key);
    if (!before) patch.added.push({ key, lines: [...lines] });
    else {
      old.delete(key);
      const range = lineRange(before.lines, lines);
      if (range) patch.changed.push({ key, ...range });
    }
  }
  patch.removed = [...old.keys()];
  const naturalOrder = previous.notebooks.filter(({ key }) => !old.has(key)).map(({ key }) => key).concat(keys(patch.added));
  const order = keys(next.notebooks);
  if (!equalLines(naturalOrder, order)) patch.order = order;
  if (!equalLines(previous.header, next.header)) patch.header = [...next.header];
  if (!equalLines(previous.footer, next.footer)) patch.footer = [...next.footer];
  if (previous.otherNote !== next.otherNote) patch.otherNote = next.otherNote;
  if (previous.executionNote !== next.executionNote) patch.executionNote = next.executionNote;
  return patch;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

function validFrame(value: unknown): value is ContextFrame {
  const frame = record(value);
  if (!frame || frame.version !== VERSION || !isDigest(frame.digest)
    || !Array.isArray(frame.notebooks) || frame.notebooks.length > MAX_NOTEBOOKS) return false;
  let bytes = 0;
  const text = (value: unknown): value is string => {
    if (typeof value !== "string" || value.length >= MAX_TEXT_BYTES - bytes) return false;
    bytes += Buffer.byteLength(value) + 1; // Count line separators too, including blank lines.
    return bytes <= MAX_TEXT_BYTES;
  };
  const lines = (value: unknown): value is string[] => {
    if (!Array.isArray(value) || value.length > MAX_TEXT_BYTES - bytes) return false;
    for (const line of value) if (!text(line)) return false;
    return true;
  };
  if (!text(frame.otherNote) || !text(frame.executionNote) || !lines(frame.header) || !lines(frame.footer)) return false;
  const seen = new Set<string>();
  for (const value of frame.notebooks) {
    const block = record(value);
    if (!block || !text(block.key) || !block.key || seen.has(block.key) || !lines(block.lines) || !block.lines.length) return false;
    seen.add(block.key);
  }
  return frame.digest === digest(frame as unknown as ContextFrame);
}

function stringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (const text of value) if (typeof text !== "string") return false;
  return true;
}

/** Apply an offline patch, rejecting wrong history, invalid ranges/order, or a mismatched result. */
export function applyContextPatch(previous: ContextFrame, patch: ContextPatch): ContextFrame {
  if (!validFrame(previous) || !patch || patch.version !== VERSION
    || patch.baseDigest !== previous.digest || !isDigest(patch.resultDigest)) throw new Error("Invalid context patch version or base digest");
  if (!stringArray(patch.removed) || !Array.isArray(patch.added) || !Array.isArray(patch.changed)
    || (patch.order !== undefined && !stringArray(patch.order))
    || (patch.header !== undefined && !stringArray(patch.header))
    || (patch.footer !== undefined && !stringArray(patch.footer))
    || (patch.otherNote !== undefined && typeof patch.otherNote !== "string")
    || (patch.executionNote !== undefined && typeof patch.executionNote !== "string")) throw new Error("Invalid context patch fields");

  const blocks = new Map(previous.notebooks.map((block) => [block.key, block]));
  const touched = new Set<string>();
  for (const key of patch.removed) {
    if (!blocks.delete(key)) throw new Error("Invalid context patch removal");
    touched.add(key);
  }
  for (const block of patch.added) {
    if (!block || typeof block.key !== "string" || blocks.has(block.key) || touched.has(block.key)
      || !stringArray(block.lines) || !block.lines.length) throw new Error("Invalid context patch addition");
    blocks.set(block.key, block);
    touched.add(block.key);
  }
  for (const range of patch.changed) {
    const before = range && blocks.get(range.key);
    if (!before || touched.has(range.key) || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.deleteCount)
      || range.start < 0 || range.start > before.lines.length || range.deleteCount < 0
      || range.deleteCount > before.lines.length - range.start || !stringArray(range.lines)) throw new Error("Invalid context patch line range");
    blocks.set(range.key, { key: range.key, lines: before.lines.slice(0, range.start).concat(range.lines, before.lines.slice(range.start + range.deleteCount)) });
    touched.add(range.key);
  }
  const order = patch.order ?? [...blocks.keys()];
  if (order.length !== blocks.size || new Set(order).size !== order.length || order.some((key) => !blocks.has(key))) throw new Error("Invalid context patch order");
  const next = captureContext({
    header: patch.header ?? previous.header,
    notebooks: order.map((key) => blocks.get(key)!),
    footer: patch.footer ?? previous.footer,
  }, patch.otherNote ?? previous.otherNote, patch.executionNote ?? previous.executionNote);
  if (!validFrame(next) || next.digest !== patch.resultDigest) throw new Error("Invalid context patch result digest or frame");
  return next;
}

const hasState = (frame: ContextFrame): boolean => !!(frame.notebooks.length || frame.otherNote || frame.executionNote);

function baseline(frame: ContextFrame): string {
  return [
    ...frame.header,
    ...(frame.notebooks.length ? frame.notebooks.flatMap(({ lines }) => ["", ...lines]) : ["", "No notebooks are represented in this snapshot; discard earlier notebook outlines."]),
    ...[frame.otherNote, frame.executionNote].filter(Boolean),
    ...frame.footer,
  ].join("\n");
}

const marked = (prefix: "-" | "+", lines: string[]): string[] =>
  lines.flatMap((line) => line.split("\n").map((part) => `${prefix} ${part}`));

function delta(previous: ContextFrame, next: ContextFrame, patch: ContextPatch): string {
  const old = new Map(previous.notebooks.map((block) => [block.key, block]));
  const label = (block: SnapshotNotebookBlock): string => block.lines[0] ?? block.key;
  const lines = [
    `<${STATE_TAG} notebooks="${next.notebooks.length}">`,
    "Notebook state update from pi-marimo, taken when the user sent their latest message and not updated during the turn.",
    "Apply to the previous state: unchanged state remains in force. '-' lines are no longer current; '+' lines replace them.",
    "Check current values through marimo-pair before relying on them.",
  ];
  for (const key of patch.removed) lines.push(`Notebook removed from this snapshot: ${label(old.get(key)!)}`);
  for (const block of patch.added) lines.push(`Notebook added: ${label(block)}`, marked("+", block.lines.slice(1)).join("\n"));
  for (const range of patch.changed) {
    const before = old.get(range.key)!;
    lines.push(`Notebook updated: ${label(before)} (replace ${range.deleteCount} line(s) starting at block line ${range.start + 1}):`,
      marked("-", before.lines.slice(range.start, range.start + range.deleteCount)).join("\n"),
      marked("+", range.lines).join("\n"));
  }
  if (patch.order) lines.push("New notebook order:", next.notebooks.map((block, i) => `${i + 1}. ${label(block)}`).join("\n"));
  const describeLines = (name: string, old: string[], next: string[]): void => {
    const range = lineRange(old, next);
    if (range) lines.push(`${name} updated:`,
      marked("-", old.slice(range.start, range.start + range.deleteCount)).join("\n"), marked("+", range.lines).join("\n"));
  };
  // The opening tag already states the new count.
  if (patch.header) describeLines("Outline header", previous.header.slice(1), patch.header.slice(1));
  if (patch.footer) describeLines("Outline footer", previous.footer.slice(0, -1), patch.footer.slice(0, -1));
  if (patch.otherNote !== undefined) lines.push(patch.otherNote ? `Other-open-notebook note replaced:\n${patch.otherNote}` : "Other-open-notebook note cleared.");
  if (patch.executionNote !== undefined) lines.push(patch.executionNote ? `Execution-state note replaced:\n${patch.executionNote}` : "Execution-state note cleared.");
  lines.push(`</${STATE_TAG}>`);
  return lines.filter(Boolean).join("\n");
}

function restore(details: unknown): ContextMetadata | undefined {
  const value = record(record(details)?.context);
  if (!value || value.version !== VERSION || !validFrame(value.frame) || value.resultDigest !== value.frame.digest) return undefined;
  if (value.kind === "baseline" && value.baseDigest === null) return { version: VERSION, kind: "baseline", baseDigest: null, resultDigest: value.frame.digest, frame: value.frame };
  if (value.kind === "delta" && isDigest(value.baseDigest) && value.baseDigest !== value.resultDigest) {
    return { version: VERSION, kind: "delta", baseDigest: value.baseDigest, resultDigest: value.frame.digest, frame: value.frame };
  }
  return undefined;
}

function visibleState(entries: readonly ContextEntry[]): { seen: boolean; frame?: ContextFrame } {
  // Pi applies the latest visible context edit to its target. Do not let stale
  // metadata on an omitted or rewritten message stand in for model-visible text.
  const edits = new Map<string, unknown>();
  for (const entry of entries) {
    if (entry.type === "context_edit" && typeof entry.targetId === "string") edits.set(entry.targetId, entry.replacement);
  }
  let latest: ContextFrame | undefined;
  let child: { baseDigest: string; frame: ContextFrame; content: string } | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== "custom_message" || entry.customType !== CONTEXT_MESSAGE_TYPE) continue;
    let content = entry.content;
    if (entry.id && edits.has(entry.id)) {
      const replacement = edits.get(entry.id);
      if (replacement === null) continue;
      content = record(replacement)?.content;
    }
    const meta = restore(entry.details);
    if (!meta || typeof content !== "string") return { seen: true };
    // Re-derive the patch from adjacent frames. A valid digest link alone does
    // not prove the model saw the text needed to reconstruct the child.
    if (child && (child.baseDigest !== meta.resultDigest || child.content !== delta(meta.frame, child.frame, diffContext(meta.frame, child.frame)))) return { seen: true };
    latest ??= meta.frame;
    if (meta.kind === "baseline") return content === baseline(meta.frame) ? { seen: true, frame: latest } : { seen: true };
    child = { baseDigest: meta.baseDigest, frame: meta.frame, content };
  }
  return { seen: !!latest };
}

export function contextMessage(next: ContextFrame, visibleEntries: readonly ContextEntry[], mode: ContextMode): ContextMessage | undefined {
  const { seen, frame: previous } = visibleState(visibleEntries);
  if (previous?.digest === next.digest || (!seen && !hasState(next))) return undefined;
  const full = baseline(next);
  if (previous && mode === "changes" && validFrame(next)) {
    const content = delta(previous, next, diffContext(previous, next));
    if (content.length < full.length) {
      return { content, details: { context: { version: VERSION, kind: "delta", baseDigest: previous.digest, resultDigest: next.digest, frame: next } } };
    }
  }
  return { content: full, details: { context: { version: VERSION, kind: "baseline", baseDigest: null, resultDigest: next.digest, frame: next } } };
}
