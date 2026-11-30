// Offline attribution of model-visible pi-marimo text. It is not a tokenizer,
// a reconstruction of provider requests, or an estimate of subscription usage.
import { captureContext, contextMessage, CONTEXT_MESSAGE_TYPE } from "./context.ts";
import type { ExecutionRecord } from "./execution.ts";
import { DEFAULT_OUTPUT_LIMIT, executionOutputCall, formatExecutionReceipt, readExecutionOutput } from "./execution-receipt.ts";
import { snapshotNotebookKey, snapshotSections, STATE_TAG, type SnapshotSections } from "./render.ts";

const COMPLETION = "pi-marimo-completion";
const EXECUTIONS = "pi-marimo-executions";
const SNAPSHOT = "pi-marimo-execution";
const nativeTools = new Set(["marimo_execute", "marimo_execution", "marimo_watch"]);
const unsupported = ["legacyState", "legacyExecution", "legacyCompletion", "contextEdit"] as const;
type Unsupported = typeof unsupported[number];
type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : undefined;
const string = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const number = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === "string");
const count = (text: string): number => { let size = 0; for (const _ of text) size++; return size; };
const date = (value: unknown): number => typeof value === "string" ? Date.parse(value) : NaN;

const intro = (n: number) => `Live state of the marimo notebook${n === 1 ? "" : "s"} connected to Pi, added automatically by pi-marimo (not`;
const promptHeader = [
  "written by the user). Taken when the user sent their latest message and not updated during the turn;",
  "the newest copy supersedes earlier ones. Check current values through marimo-pair before relying on them.",
];
const requestHeader = ["written by the user). It is replaced with a fresh copy on every request, so trust this over older reads."];
const outlines = ["The current notebook (the one used most recently) comes first and in full; the others are outlines", "with only the cells that need attention."];
const full = ["The current notebook (the one used most recently) comes first; each is shown in full."];
const instructions = [
  "Cells are listed in notebook order under their markdown headings, by cell id. Inspect or change cells",
  "through the marimo-pair skill, not by editing the .py file, passing the flags on each notebook's",
  "marimo-pair line so every call names its notebook.",
];
const otherPrefix = "Other marimo notebooks open under this directory, not used in this session (work in one through marimo-pair to follow it): ";
const hintPrefix = "To resume when notebook work finishes, use marimo_watch with its notebook path: ";
const hintSuffix = ". Read results with marimo_execution; do not poll a busy kernel with Python.";
const heading = /^=== (.+) \((current|also followed); (https?:\/\/[^\s,]+), session ([^\s)]+)\) ===$/u;

/** Recognize only the full snapshot contract; text from other formats is not a frame. */
export function parseLegacyState(text: string): ReturnType<typeof captureContext> | undefined {
  if (Buffer.byteLength(text) > 1024 * 1024) return;
  const lines = text.split("\n");
  const notebooks: SnapshotSections["notebooks"] = [];
  const header: string[] = [], footer: string[] = [];
  let other = "", hint = "", executions = "";
  let i = 0;
  const eat = (expected: string[]) => {
    if (!expected.every((line, j) => line === lines[i + j])) return false;
    i += expected.length;
    return true;
  };
  const opener = new RegExp(`^<${STATE_TAG} notebooks="([1-9]\\d*)">$`, "u").exec(lines[0] ?? "");
  if (opener) {
    const n = Number(opener[1]);
    if (n > 32 || !eat([opener[0], intro(n)]) || (!eat(promptHeader) && !eat(requestHeader))) return;
    if (n > 1 && !eat(outlines) && !eat(full)) return;
    if (!eat(instructions)) return;
    header.push(...lines.slice(0, i));
    while (notebooks.length < n && eat([""])) {
      const start = i;
      const identity = heading.exec(lines[i] ?? "");
      if (!identity || !lines[i + 1]?.startsWith("marimo-pair: ") || !lines[i + 2]?.startsWith("Kernel: ")) return;
      const key = snapshotNotebookKey({ path: identity[1]!, url: identity[3]!, sessionId: identity[4]! });
      i += 3;
      while (lines[i] && lines[i] !== `</${STATE_TAG}>` && !lines[i]!.startsWith(hintPrefix)) {
        // A second notebook delimiter without the required blank line is not part of this format.
        if (lines[i]!.startsWith("=== ")) return;
        i++;
      }
      if (notebooks.some(block => block.key === key)) return;
      // Old snapshots contain elapsed durations, not start timestamps. Preserve
      // them verbatim rather than inferring a run identity or subtracting time.
      notebooks.push({ key, lines: lines.slice(start, i) });
    }
    if (notebooks.length !== n) return;
    const next = lines[i];
    if (next?.startsWith(hintPrefix) && next.endsWith(hintSuffix)) { hint = next; i++; }
    if (!eat([`</${STATE_TAG}>`])) return;
    footer.push(`</${STATE_TAG}>`);
  }
  if (lines[i]?.startsWith(otherPrefix) && lines[i]!.length > otherPrefix.length) other = lines[i++]!;
  if (/^Marimo executions \((?:auto|off)\):$/u.test(lines[i] ?? "")) {
    // Each native execution row declares its state and notification policy.
    const rows = lines.slice(i + 1);
    if (!rows.length || rows.length > 12 || rows.some(row => !/^.+: .+ · (?:starting|running|reconnecting|succeeded|failed|interrupted|unknown) · (?:not subscribed|resume armed) · .+$/u.test(row))) return;
    executions = lines.slice(i).join("\n");
    i = lines.length;
  }
  if (i !== lines.length || !(notebooks.length || other || executions)) return;
  return captureContext(opener ? { header, notebooks, footer } : snapshotSections([], { refresh: "prompt" }),
    other, [executions, hint].filter(Boolean).join("\n"));
}

function textContent(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value) || !value.every(v => object(v)?.type === "text" && typeof v.text === "string")) return;
  return value.map(v => v.text).join("\n");
}

function record(value: unknown): ExecutionRecord | undefined {
  const r = object(value), target = object(r?.target);
  if (!r || r.version !== 1 || !string(r.id) || string(r.label) === undefined || !string(target?.canonicalPath)
    || (r.kind !== "execute" && r.kind !== "watch") || !/^(starting|running|reconnecting|succeeded|failed|interrupted|unknown)$/u.test(string(r.state) ?? "")
    || number(r.startedAt) === undefined || (r.endedAt !== undefined && number(r.endedAt) === undefined)
    || (r.summary !== undefined && typeof r.summary !== "string") || !strings(r.errors) || !strings(r.blocked)
    || typeof r.stdout !== "string" || typeof r.stderr !== "string"
    || number(r.stdoutOmittedBytes) === undefined || number(r.stderrOmittedBytes) === undefined) return;
  // Only the fields checked above are consulted by the offline formatters.
  return r as unknown as ExecutionRecord;
}
const disabled = "Automatic continuation is disabled by completion.mode=off.";
const caveat = "A native CLI success confirms only its Python request, not every downstream notebook cell. Other work in the same kernel may still be busy; inspect new notebook errors/blocked cells before continuing. Do not retry an unknown outcome automatically.";
function oldStream(name: "stdout" | "stderr", text: string, omitted: number, completion: boolean): string {
  const tail = completion ? Array.from(text).slice(-4096).join("") : text;
  const missing = omitted + Buffer.byteLength(text) - Buffer.byteLength(tail);
  return text || missing ? `\n${name}${missing ? ` (${missing} earlier bytes omitted)` : ""}:\n${tail}` : "";
}
function oldReceipt(r: ExecutionRecord, completion = false): string {
  const errors = r.errors.join("\n"), blocked = r.blocked.join(", ");
  return `${r.id}: ${r.label} · ${r.state}\n${r.target.canonicalPath}\n${r.summary ?? ""}`
    + (r.errors.length ? `\nNew notebook errors:\n${completion ? errors.slice(-2048) : errors}` : "")
    + (r.blocked.length ? `\nBlocked cells: ${completion ? blocked.slice(-1024) : blocked}` : "")
    + oldStream("stdout", r.stdout, r.stdoutOmittedBytes, completion) + oldStream("stderr", r.stderr, r.stderrOmittedBytes, completion);
}

// The scenarios differ only in whether all of the omitted *retained* middle is
// requested. Charge exact page text and model an explicit invocation and page
// envelope; retention losses cannot be fetched and are never counted here.
function replayReceipt(r: ExecutionRecord, notice?: string) {
  const receipt = formatExecutionReceipt(r, { notice });
  const omitted = receipt.outputView.previewOmittedCodePoints;
  let characters = 0, pages = 0;
  for (let offset = 1_000, end = offset + omitted; offset < end;) {
    const limit = Math.min(DEFAULT_OUTPUT_LIMIT, end - offset);
    const page = readExecutionOutput(r, "stdout", offset, limit);
    const terminal = !["starting", "running", "reconnecting"].includes(r.state);
    const next = page.nextOffset === null ? "None (end of retained text)." : `${page.nextOffset}; ${executionOutputCall(r.id, page.stream, page.nextOffset, limit)}`;
    const header = [`${r.id}: ${r.label} · ${r.state}\n${r.target.canonicalPath}`,
      `${page.stream} offset ${offset}–${offset + limit} (end exclusive); retained length: ${page.totalRetainedCodePoints} Unicode code points.`,
      `Retention loss: ${page.retentionLossBytes} earlier bytes (no longer available).`, `Next offset: ${next}`,
      terminal ? "" : "Live retained tail; offsets can shift as output arrives.",
      r.state === "unknown" ? "Do not retry an unknown outcome automatically." : ""].filter(Boolean).join("\n");
    characters += count(`${executionOutputCall(r.id, page.stream, offset, limit)}\n${header}\n${page.text}`);
    pages++;
    offset += limit;
  }
  return { content: receipt.content, detailCharacters: characters, pages, omitted, retentionLossBytes: r.stdoutOmittedBytes + r.stderrOmittedBytes };
}

type Footprint = { original: number; zeroDetail: number; allDetail: number };
const zero = (): Footprint => ({ original: 0, zeroDetail: 0, allDetail: 0 });
const keys = Object.keys(zero()) as (keyof Footprint)[];
const plus = (a: Footprint, b: Footprint): Footprint => ({ original: a.original + b.original, zeroDetail: a.zeroDetail + b.zeroDetail, allDetail: a.allDetail + b.allDetail });
const minus = (a: Footprint, b: Footprint): Footprint => ({ original: a.original - b.original, zeroDetail: a.zeroDetail - b.zeroDetail, allDetail: a.allDetail - b.allDetail });
const empty = (original = 0, replacement = original, detail = 0): Footprint => ({ original, zeroDetail: replacement, allDetail: replacement + detail });
const footprints = () => ({ emitted: zero(), requestReads: zero() });
const usageKeys = ["input", "cacheRead", "cacheWrite", "output"] as const;
const usage = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
const rollup = () => ({ assistantResponses: 0, requestsAttributed: 0, withRecordedUsage: 0, withLinearPrice: 0,
  recordedUsage: usage(), recordedUsageCostUsd: usage(), requestReads: zero(), linearApiPriceEquivalentUsd: zero() });
type Rollup = ReturnType<typeof rollup>;

interface Entry extends ObjectValue { id: string; parentId: string | null; type: string }
type ReplayMessage = NonNullable<ReturnType<typeof contextMessage>>;
type StateLink = { depth: number; entry: { type: "custom_message"; customType: string; details?: ReplayMessage["details"]; content?: string }; previous?: StateLink };
interface Path {
  depth: number; prefix: Footprint; excluded: Footprint; firstKept: number;
  edits: number; excludedEdits: number; state?: StateLink;
}
const root: Path = { depth: 0, prefix: zero(), excluded: zero(), firstKept: 1, edits: 0, excludedEdits: 0 };
function visibleStates(path: Path) {
  const states: StateLink["entry"][] = [];
  for (let link = path.state; link && link.depth >= path.firstKept; link = link.previous) {
    states.push(link.entry);
    if (!link.entry.details || link.entry.details.context.kind === "baseline") break;
  }
  return states.reverse();
}

export interface MeasureOptions {
  /** Inclusive start, exclusive end (milliseconds since epoch). */
  since?: number;
  until?: number;
  /** Known catalog thresholds, not a claim about the historical account's rates. */
  pricingThresholds?: (provider: string, model: string) => readonly number[];
}

/** `sessions` are separate JSONL streams; entry IDs are resolved only within their own stream. */
export function measureContext(sessions: Iterable<Iterable<string>>, options: MeasureOptions = {}) {
  const overall = rollup(), models = new Map<string, { provider: string; model: string; totals: Rollup }>();
  const total = footprints(), responses = new Set<string>(), emissions = new Set<string>();
  const orphanedResponses: Entry[] = [];
  const skipped = { invalidJsonLines: 0, invalidEntries: 0, unreachableEntries: 0, missingTimestamps: 0,
    missingRequestAncestry: 0, duplicateResponses: 0, contextEditedRequests: 0,
    unsupported: Object.fromEntries(unsupported.map(key => [key, 0])) as Record<Unsupported, number> };
  const detailFetch = { previewedReceipts: 0, omittedRetainedCodePoints: 0, receiptRetentionLossBytes: 0, modeledFetchToolCalls: 0, modeledFetchEmittedCharacters: 0 };
  const tiers = new Map<string, { provider: string; model: string; inputTokensAbove: number; requestsObserved: number; originalAbove: number;
    zeroDetailCrossDown: number; zeroDetailCrossUp: number; allDetailCrossDown: number; allDetailCrossUp: number }>();
  const inWindow = (at: number) => Number.isFinite(at) && at >= (options.since ?? -Infinity) && at < (options.until ?? Infinity);
  const entryKey = (e: Entry) => [e.type, e.id, e.timestamp];

  function response(e: Entry, path?: Path) {
    const msg = e.type === "message" ? object(e.message) : undefined;
    if (msg?.role !== "assistant") return;
    const timestamp = number(msg.timestamp) ?? date(e.timestamp);
    if (!Number.isFinite(timestamp)) { skipped.missingTimestamps++; return; }
    if (!inWindow(timestamp)) return;
    const provider = string(msg.provider) ?? "unknown", model = string(msg.model) ?? "unknown";
    const id = JSON.stringify(msg.responseId && typeof msg.responseId === "string"
      ? [provider, msg.responseId] : [provider, model, e.id, timestamp]);
    if (responses.has(id)) { skipped.duplicateResponses++; return; }
    responses.add(id);
    const key = JSON.stringify([provider, model]);
    let breakdown = models.get(key);
    if (!breakdown) { breakdown = { provider, model, totals: rollup() }; models.set(key, breakdown); }
    const recorded = object(msg.usage), cost = object(recorded?.cost);
    const inputKeys = ["input", "cacheRead", "cacheWrite"] as const;
    const withUsage = usageKeys.every(k => number(recorded?.[k]) !== undefined);
    const input = inputKeys.reduce((sum, k) => sum + (number(recorded?.[k]) ?? 0), 0);
    const priced = withUsage && input > 0 && inputKeys.every(k => !recorded?.[k] || number(cost?.[k]) !== undefined);
    const rate = priced ? inputKeys.reduce((sum, k) => sum + (number(cost?.[k]) ?? 0), 0) / input : 0;
    if (!path) skipped.missingRequestAncestry++;
    else if (path.edits > path.excludedEdits) skipped.contextEditedRequests++;
    const reads = path && path.edits === path.excludedEdits ? minus(path.prefix, path.excluded) : undefined;
    for (const target of [overall, breakdown.totals]) {
      target.assistantResponses++;
      if (withUsage) target.withRecordedUsage++;
      for (const k of usageKeys) {
        target.recordedUsage[k] += number(recorded?.[k]) ?? 0;
        target.recordedUsageCostUsd[k] += number(cost?.[k]) ?? 0;
      }
      if (!reads) continue;
      target.requestsAttributed++;
      target.requestReads = plus(target.requestReads, reads);
      if (priced) {
        target.withLinearPrice++;
        for (const k of keys) target.linearApiPriceEquivalentUsd[k] += reads[k] / 4 * rate;
      }
    }
    if (reads && withUsage && input > 0) for (const threshold of new Set(options.pricingThresholds?.(provider, model) ?? [])) {
      if (number(threshold) === undefined) continue;
      const tierKey = JSON.stringify([provider, model, threshold]);
      let t = tiers.get(tierKey);
      if (!t) {
        t = { provider, model, inputTokensAbove: threshold, requestsObserved: 0, originalAbove: 0,
          zeroDetailCrossDown: 0, zeroDetailCrossUp: 0, allDetailCrossDown: 0, allDetailCrossUp: 0 };
        tiers.set(tierKey, t);
      }
      t.requestsObserved++;
      const above = input > threshold;
      if (above) t.originalAbove++;
      for (const scenario of ["zeroDetail", "allDetail"] as const) {
        const nextAbove = input + (reads[scenario] - reads.original) / 4 > threshold;
        if (above && !nextAbove) t[`${scenario}CrossDown`]++;
        if (!above && nextAbove) t[`${scenario}CrossUp`]++;
      }
    }
  }

  for (const session of sessions) {
    const entries = new Map<string, Entry>(), children = new Map<string | null, Entry[]>();
    for (const line of session) {
      if (!line.trim()) continue;
      let value: unknown;
      try { value = JSON.parse(line); } catch { skipped.invalidJsonLines++; continue; }
      const e = object(value);
      if (e?.type === "session") continue;
      if (!e || typeof e.type !== "string" || !string(e.id) || (e.parentId !== null && !string(e.parentId)) || entries.has(e.id as string)) {
        skipped.invalidEntries++; continue;
      }
      const entry = e as Entry;
      entries.set(entry.id, entry);
      const siblings = children.get(entry.parentId) ?? [];
      siblings.push(entry);
      children.set(entry.parentId, siblings);
    }
    const seen = new Set<string>(), active = new Map<string, Path>(), records = new Map<string, ExecutionRecord>();
    type Visit = { entry: Entry; parent: Path } | { id: string; restore?: { id: string; previous?: ExecutionRecord } };
    const stack: Visit[] = (children.get(null) ?? []).map(entry => ({ entry, parent: root })).reverse();
    while (stack.length) {
      const visit = stack.pop()!;
      if ("id" in visit) {
        active.delete(visit.id);
        if (visit.restore) {
          const { id, previous } = visit.restore;
          if (previous) records.set(id, previous); else records.delete(id);
        }
        continue;
      }
      const { entry: e, parent } = visit;
      seen.add(e.id);
      response(e, parent); // A response is not part of its own request.
      const path = { ...parent, depth: parent.depth + 1 };
      let contribution = zero(), reason: Unsupported | undefined;
      let receipts: ReturnType<typeof replayReceipt>[] = [];
      let receiptHeadline = "";
      let restore: Extract<Visit, { id: string }>["restore"];
      const msg = e.type === "message" ? object(e.message) : undefined;
      const custom = e.type === "custom_message" ? string(e.customType) : undefined;
      if (e.type === "compaction") {
        const first = string(e.firstKeptEntryId);
        const kept = first ? active.get(first) : undefined;
        // Pi starts at firstKept only when it is on this ancestry. Self or a
        // missing first-kept entry retains no pre-compaction messages.
        const exclude = kept ?? parent;
        path.excluded = exclude.prefix;
        path.excludedEdits = exclude.edits;
        path.firstKept = exclude.depth + 1;
      } else if (e.type === "context_edit") {
        path.edits++;
        reason = "contextEdit";
      } else if (e.type === "custom" && e.customType === SNAPSHOT) {
        const data = object(e.data);
        const r = data?.version === 1 && data.kind === "snapshot" ? record(data.record) : undefined;
        if (r) { restore = { id: r.id, previous: records.get(r.id) }; records.set(r.id, r); }
      } else if (custom === CONTEXT_MESSAGE_TYPE) {
        const text = textContent(e.content);
        const existing = object(e.details)?.context;
        const frame = !existing && text !== undefined ? parseLegacyState(text) : undefined;
        if (frame && parent.edits === parent.excludedEdits) {
          const next = contextMessage(frame, visibleStates(parent), "changes");
          contribution = empty(count(text!), count(next?.content ?? ""));
          if (next) path.state = { depth: path.depth, entry: { type: "custom_message", customType: CONTEXT_MESSAGE_TYPE, ...next }, previous: parent.state };
        } else {
          reason = existing ? undefined : "legacyState";
          contribution = empty(count(text ?? ""));
          // Don't try to chain either unrecognized legacy or already-modern text
          // onto replayed state with potentially different digests.
          path.state = { depth: path.depth, entry: { type: "custom_message", customType: CONTEXT_MESSAGE_TYPE }, previous: parent.state };
        }
      } else if (custom === COMPLETION) {
        const text = textContent(e.content), details = object(e.details);
        let completion: ExecutionRecord[] = [];
        if (details?.version === 2 && Array.isArray(details.executions) && details.executions.length <= 12) {
          completion = details.executions.flatMap(item => {
            const id = string(object(item)?.id), r = id ? records.get(id) : undefined;
            return r ? [r] : [];
          });
        }
        const body = completion.map(r => oldReceipt(r, true)).join("\n\n");
        const headline = completion.map(r => `${r.id}: ${r.state}`).join("\n");
        const old = `${headline}\n\n${body.length > 22_000 ? "Some details omitted; use marimo_execution with an ID for its result.\n" : ""}${body.slice(-22_000)}\n\n${caveat}`;
        if (text === old && completion.length > 0 && completion.length === (details?.executions as unknown[]).length) {
          // Announcement marks are not stored in v2 completions. Conservatively
          // replay complete retained receipts, not guessed already-seen prefixes.
          receiptHeadline = `${headline}\n\n`;
          receipts = completion.map(r => replayReceipt(r));
        } else if (typeof details?.retainedText !== "string") reason = "legacyCompletion";
        contribution = empty(count(text ?? ""));
      } else if (custom === EXECUTIONS || (msg?.role === "toolResult" && nativeTools.has(string(msg.toolName) ?? ""))) {
        const source = custom ? e : msg!;
        const text = textContent(source.content), details = object(source.details), r = record(details);
        if (text !== undefined && r) {
          const old = oldReceipt(r);
          if (text === old || text === `${old}\n${disabled}`) receipts = [replayReceipt(r, text === old ? undefined : disabled)];
        }
        if (!receipts.length && !details?.outputView && !details?.retainedText) reason = "legacyExecution";
        contribution = empty(count(text ?? ""));
      }
      if (receipts.length) {
        contribution = empty(contribution.original, count(receiptHeadline + receipts.map(r => r.content).join("\n\n")), receipts.reduce((n, r) => n + r.detailCharacters, 0));
      }
      if (reason || contribution.original || contribution.zeroDetail || receipts.length) {
        const id = JSON.stringify(entryKey(e));
        const timestamp = Number.isFinite(date(e.timestamp)) ? date(e.timestamp) : number(msg?.timestamp) ?? NaN;
        if (!emissions.has(id)) {
          if (!Number.isFinite(timestamp)) skipped.missingTimestamps++;
          if (inWindow(timestamp)) {
            emissions.add(id);
            if (reason) skipped.unsupported[reason]++;
            total.emitted = plus(total.emitted, contribution);
            for (const r of receipts) {
              if (r.omitted) detailFetch.previewedReceipts++;
              detailFetch.omittedRetainedCodePoints += r.omitted;
              detailFetch.receiptRetentionLossBytes += r.retentionLossBytes;
              detailFetch.modeledFetchToolCalls += r.pages;
              detailFetch.modeledFetchEmittedCharacters += r.detailCharacters;
            }
          }
        }
      }
      path.prefix = plus(parent.prefix, contribution);
      active.set(e.id, parent);
      stack.push({ id: e.id, restore });
      const branch = children.get(e.id) ?? [];
      for (let i = branch.length - 1; i >= 0; i--) stack.push({ entry: branch[i]!, parent: path });
    }
    for (const e of entries.values()) if (!seen.has(e.id)) {
      skipped.unreachableEntries++;
      if (e.type === "message" && object(e.message)?.role === "assistant") orphanedResponses.push(e);
    }
  }
  // Prefer the copy whose request ancestry survived, independent of file order.
  for (const e of orphanedResponses) response(e);
  total.requestReads = overall.requestReads;
  const approximateTokens = (chars: Footprint): Footprint => ({ original: chars.original / 4, zeroDetail: chars.zeroDetail / 4, allDetail: chars.allDetail / 4 });
  return {
    assumptions: {
      scope: "Textual pi-marimo state and native execution results/completions in provided session ancestry; not provider wire input, compaction summaries, generic shell/codemode output, or a causal workflow replay.",
      window: "Start inclusive, end exclusive. Emissions use entry times; requests use assistant start times when present. Earlier ancestors can contribute request reads.",
      characters: "Unicode code points; all character-derived tokens are approximate at four characters per token.",
      history: "Unique persisted assistant responses approximate historical main-model requests. Unrecorded retries, compaction calls and standalone usage records are not counted. Historical usage and call counts are unchanged in both scenarios.",
      unsupported: "Unrecognized format is unchanged (counting its visible text if recognized as plain text); requests with active context edits or missing ancestry have no attributed reads. Unsupported emissions are counted within the selected time window.",
      detail: "Zero-detail fetches nothing. For each replayed legacy receipt, all-detail models fetching the entire omitted retained middle once, adds exact slice text and modeled invocation/page headers, then charges those characters on every later historical request retaining that receipt. Timing is modeled at receipt position; additional inference requests and other context/output on those requests are not priced. Already-modern receipts and actual detail reads are left unchanged. Repeated retention-loss figures are observations, not unique lost bytes.",
      price: "Direct linear API-price-equivalent only, using each request's recorded input/cache token mix and USD costs. Unpriced requests are excluded from USD attribution. No output, changed cache behavior, tier repricing, billing or subscription allowance claim.",
      tiers: "Separate threshold scenario using recorded input + cache tokens and the estimated change in retained text. Only supplied catalog thresholds are evaluated; counts are not added to linear USD attribution.",
    },
    characters: total,
    approximateTokensAtFourCharacters: { emitted: approximateTokens(total.emitted), requestReads: approximateTokens(total.requestReads) },
    detailFetch,
    overall,
    models: [...models.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model)),
    pricingTierScenarios: [...tiers.values()],
    skipped,
  };
}

export interface FixedTaskStep { modelRequest: boolean; tools: { name: string; site: "main" | "helper" }[] }
/** Controlled orchestration counts, separate from historical request attribution. */
export function compareFixedTask(before: FixedTaskStep[], after: FixedTaskStep[]) {
  const summarize = (steps: FixedTaskStep[]) => {
    let mainModelRequests = 0, mainToolCalls = 0, helperToolCalls = 0;
    for (const step of steps) {
      if (step.modelRequest) mainModelRequests++;
      for (const tool of step.tools) {
        if (tool.site === "main") mainToolCalls++; else helperToolCalls++;
      }
    }
    return { mainModelRequests, mainToolCalls, helperToolCalls, totalToolCalls: mainToolCalls + helperToolCalls };
  };
  return { before: summarize(before), after: summarize(after) };
}
