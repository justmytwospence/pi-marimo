// Pi-facing execution ownership and delivery. The process host owns CLI clients;
// this adapter can be discarded on reload without interrupting their Python.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MAX_RETAINED_BYTES, MAX_RETAINED_LINES, ownExecutions, type ExecutionActivity, type ExecutionHost, type ExecutionOwner, type ExecutionRecord, type ExecutionTarget } from "./core/execution.ts";
import { DEFAULT_OUTPUT_LIMIT, MAX_OUTPUT_LIMIT, executionOutputCall, formatExecutionReceipt, readExecutionOutput, type OutputStream } from "./core/execution-receipt.ts";
import { hasNews, shownMark } from "./core/novelty.ts";
import { sameServer } from "./core/touch.ts";
import type { Followed } from "./core/watcher.ts";
import { executionToolRenderers } from "./ui/execution-render.ts";

export const EXECUTION_ENTRY = "pi-marimo-execution";
export const COMPLETION_MESSAGE = "pi-marimo-completion";
export const EXECUTIONS_MESSAGE = "pi-marimo-executions";
export const DEFAULT_YIELD_MS = 30_000;
export const MAX_YIELD_MS = 120_000;
export type CompletionMode = "subscribed" | "all" | "off";
export interface ExecutionConfig {
  execution: { command: string[] };
  completion: { mode: CompletionMode };
}

let warnedMode = false;
/** Normalize after loadConfig; preserve unrelated settings and never resolve/install a CLI here. */
export function normalizeExecutionConfig<T extends object>(config: T, warn: (message: string) => void = () => {}): T & ExecutionConfig {
  const raw = config as { execution?: { command?: unknown }; completion?: { mode?: unknown } };
  const given = raw.completion?.mode;
  const mode = given === "all" || given === "off" || given === "subscribed" ? given : "subscribed";
  if (given !== undefined && given !== mode && !warnedMode) {
    warnedMode = true;
    warn("marimo: invalid completion.mode; using subscribed (expected subscribed, all, or off).");
  }
  return {
    ...config,
    execution: { command: Array.isArray(raw.execution?.command) ? raw.execution.command.filter((s): s is string => typeof s === "string" && s.length > 0) : [] },
    completion: { mode },
  };
}

export type ExecutionPi = Pick<ExtensionAPI, "appendEntry" | "sendMessage">;
export type ExecutionContext = Pick<ExtensionContext, "cwd"> & {
  hasPendingMessages?: () => boolean;
  sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId" | "getLeafId" | "getBranch">;
};
/** All notebook/server integration lives in index. No companion extension is consulted. */
export interface ExecutionDependencies {
  /** Live watcher state, independent of the debounced snapshot used for display. */
  followed(): readonly Followed[];
  /** Apply explicit argv, remembered own-server argv/cwd, then serverCommand fallback. */
  command(followed: Followed, config: ExecutionConfig, cwd: string): { command: string[]; cwd: string };
  /** Existing writable-target path; may reuse followed.attachment without opening a new consumer. */
  acquireTarget(followed: Followed): Promise<{ url: string; sessionId: string; notebookId: string; runtimeId: string }>;
  engage(followed: Followed): void;
  host?: () => ExecutionHost;
  id?: () => string;
  onChange?: () => void;
  /** True while the agent is mid-turn: only completions with news are sent then; the rest wait for the turn to end. */
  agentBusy?: () => boolean;
}
export interface ExecutionSelector { notebook?: string; url?: string }
export interface ExecuteParams extends ExecutionSelector { code: string; label?: string; subscribe?: boolean; yield_ms?: number }
export interface ExecutionReply {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
}

const terminal = (r: ExecutionRecord): boolean => !["starting", "running", "reconnecting"].includes(r.state);
const completionId = (id: string): string => `pi-marimo-execution:${id}`;
const targetOf = ({ attachment: { url, path, sessionId, notebookId, runtimeId }, canonicalPath }: Followed): ExecutionTarget =>
  ({ url, path, canonicalPath: canonicalPath ?? path, sessionId, notebookId, runtimeId });
const busyCells = (f: Followed): string[] => [...f.notebook.cells.values()].filter(c => c.status === "running" || c.status === "queued").map(c => c.id);
const sameTarget = (a: ExecutionTarget, b: ExecutionTarget): boolean => sameServer(a.url, b.url) && a.canonicalPath === b.canonicalPath && a.sessionId === b.sessionId;
// Exact kernel identity for both dispatch currency and watch reuse, not native busy exclusion.
const sameKernel = (a: ExecutionTarget, b: ExecutionTarget): boolean => sameTarget(a, b) && a.runtimeId === b.runtimeId;
const reply = (text: string, details: Record<string, unknown>): ExecutionReply => ({ content: [{ type: "text", text }], details });
const offNotice = "Automatic continuation is disabled by completion.mode=off.";

const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
/** Session data is untrusted/versioned metadata, not authority to launch or import arbitrary fields. */
function savedRecord(value: unknown): value is ExecutionRecord {
  const r = object(value);
  const owner = object(r?.owner);
  const target = object(r?.target);
  const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === "string");
  return !!r && r.version === 1 && typeof r.id === "string" && r.id.length > 0 &&
    !!owner && typeof owner.sessionId === "string" && owner.sessionId.length > 0 && typeof owner.anchorId === "string" && owner.anchorId.length > 0 &&
    !!target && [target.url, target.path, target.canonicalPath, target.sessionId, target.notebookId, target.runtimeId].every(v => typeof v === "string" && v.length > 0) &&
    (r.kind === "execute" || r.kind === "watch") && typeof r.label === "string" &&
    typeof r.state === "string" && ["starting", "running", "reconnecting", "succeeded", "failed", "interrupted", "unknown"].includes(r.state) &&
    typeof r.startedAt === "number" && Number.isFinite(r.startedAt) && (r.endedAt === undefined || typeof r.endedAt === "number" && Number.isFinite(r.endedAt)) &&
    typeof r.notification === "string" && ["explicit", "automatic", "none"].includes(r.notification) && typeof r.delivery === "string" && ["pending", "queued", "delivered", "suppressed"].includes(r.delivery) &&
    typeof r.detached === "boolean" && typeof r.stdout === "string" && typeof r.stderr === "string" &&
    [r.stdoutOmittedBytes, r.stderrOmittedBytes].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0) &&
    (r.summary === undefined || typeof r.summary === "string") && strings(r.errors) && strings(r.blocked);
}

function snapshotRecord(data: unknown, sessionId: string, anchors: ReadonlySet<string>): ExecutionRecord | undefined {
  const d = object(data);
  if (d?.version === 1 && d.kind === "snapshot" && savedRecord(d.record) && d.record.owner.sessionId === sessionId && anchors.has(d.record.owner.anchorId)) return d.record;
}

function boundedStream(text: string): boolean {
  return Buffer.byteLength(text) <= MAX_RETAINED_BYTES && text.split("\n").length - Number(text.endsWith("\n")) <= MAX_RETAINED_LINES;
}

function descriptor(r: ExecutionRecord) {
  return { id: r.id, label: r.label, target: r.target, state: r.state, startedAt: r.startedAt, endedAt: r.endedAt, summary: r.summary, errors: r.errors, blocked: r.blocked, stdoutOmittedBytes: r.stdoutOmittedBytes, stderrOmittedBytes: r.stderrOmittedBytes };
}

/** The tools and slash aliases share this one session-bound adapter. */
export class ExecutionSession {
  private ctx?: ExecutionContext;
  private host?: ExecutionHost;
  private sessionId?: string;
  private config: ExecutionConfig = normalizeExecutionConfig({});
  private followed: Followed[] = [];
  private release?: () => void;
  private policy?: ExecutionOwner;
  private scheduled = false;
  private generation = 0;
  private fingerprints = new Map<string, string>();
  private foreground = new Set<string>();
  private ledger = new Set<string>();
  private failedDelivery = new Set<string>();
  /** The branch's entry ids by leaf, so per-render activity does not walk the whole session. */
  private branchIds?: { leaf: string | null; ids: Set<string> };

  constructor(private readonly pi: ExecutionPi, private readonly deps: ExecutionDependencies) {}

  start(ctx: ExecutionContext, config: object): void {
    this.shutdown();
    this.ctx = ctx;
    this.config = normalizeExecutionConfig(config);
    this.sessionId = typeof ctx.sessionManager.getSessionId === "function" ? ctx.sessionManager.getSessionId() : undefined;
    if (typeof this.sessionId !== "string" || !this.sessionId || typeof ctx.sessionManager.getLeafId !== "function" || typeof ctx.sessionManager.getBranch !== "function") {
      this.sessionId = undefined;
      return;
    }
    this.host = (this.deps.host ?? ownExecutions)();
    this.fingerprints.clear();
    this.ledger.clear();
    this.failedDelivery.clear();
    const anchors = this.anchors();
    const live = new Set(this.host.list(this.sessionId, anchors).map(r => r.id));
    const records = new Map<string, ExecutionRecord>();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === EXECUTION_ENTRY) {
        const data = object(entry.data);
        const record = snapshotRecord(data, this.sessionId, anchors);
        if (record) records.set(record.id, record);
        if (data?.version === 1 && data.kind === "policy" && data.sessionId === this.sessionId) this.policy = { sessionId: this.sessionId, anchorId: entry.id };
      }
      // Pi persists native sendMessage as custom_message, not message.role=custom.
      // Details may contain arbitrary additional renderer metadata.
      if (entry.type === "custom_message" && entry.customType === COMPLETION_MESSAGE) {
        const ids = (entry.details as { ids?: unknown } | undefined)?.ids;
        if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") this.ledger.add(id);
      }
    }
    this.host.restore([...records.values()]);
    for (const r of this.records()) {
      // A process may have died between persisting a terminal result and claiming
      // its inline response. Requeue the result, never its Python request.
      if (!live.has(r.id) && terminal(r) && r.delivery === "pending" && !r.detached) this.host.markDetached(r.id);
      if (this.ledger.has(completionId(r.id))) { this.host.markQueued(r.id); this.host.markDelivered(r.id); }
      else if (this.config.completion.mode === "off" && r.notification !== "none") this.host.unsubscribe(r.owner, r.id);
      else if (r.delivery === "queued" && ctx.hasPendingMessages?.() !== true) this.host.retryDelivery(r.id);
    }
    const generation = this.generation;
    this.release = this.host.subscribeOwner(this.sessionId, () => {
      if (generation === this.generation) this.changed(true);
    });
    this.syncPolicy();
    this.changed();
  }

  update(followed: Followed[]): void {
    this.followed = [...followed];
    this.syncPolicy();
    this.changed();
  }

  /** Context is optional; bookkeeping and native follow-ups are not. */
  beforeTurn(): string {
    // Retry only failed enqueue attempts here; an accepted follow-up can still be in Pi's queue.
    for (const id of this.failedDelivery) if (this.records().some(r => r.id === id)) this.host?.retryDelivery(id);
    this.failedDelivery.clear();
    for (const entry of this.ctx?.sessionManager.getBranch() ?? []) {
      if (entry.type !== "custom_message" || entry.customType !== COMPLETION_MESSAGE) continue;
      const ids = object(entry.details)?.ids;
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") this.ledger.add(id);
    }
    this.syncPolicy();
    this.changed();
    const records = this.records().filter(r => !terminal(r) || r.delivery === "pending" || r.delivery === "queued").slice(0, 12);
    return records.length ? `Marimo executions (${this.config.completion.mode}):\n${records.map(r => `${r.id}: ${r.label} · ${r.state} · ${r.notification === "none" ? "not subscribed" : "resume armed"} · ${r.target.canonicalPath}`).join("\n")}` : "";
  }

  settled(): void {
    if (!this.ctx || !this.host || this.ctx.hasPendingMessages?.() === true) return;
    for (const r of this.records()) if (r.delivery === "queued" && !this.ledger.has(completionId(r.id))) this.host.retryDelivery(r.id);
    this.changed();
  }

  /** Pi's sendMessage is fire-and-forget. A message_end event confirms actual consumption, not just enqueue. */
  messageDelivered(message: unknown): void {
    if (!this.ctx || !this.host || this.ctx.sessionManager.getSessionId() !== this.sessionId) return;
    const custom = message as { role?: string; customType?: string; details?: { ids?: unknown } } | undefined;
    if (custom?.role !== "custom" || custom.customType !== COMPLETION_MESSAGE || !Array.isArray(custom.details?.ids)) return;
    const ids = new Set(custom.details.ids.filter((id): id is string => typeof id === "string"));
    for (const r of this.records()) if (ids.has(completionId(r.id))) {
      this.ledger.add(completionId(r.id));
      this.host.markQueued(r.id);
      this.host.markDelivered(r.id);
      this.persist(this.host.get(r.owner, r.id));
    }
  }

  shutdown(): void {
    this.generation++;
    this.release?.();
    this.release = undefined;
    if (this.policy) this.host?.observeAll(this.policy, [], false);
    this.policy = undefined;
    this.ctx = undefined;
    this.branchIds = undefined;
    this.followed = [];
    this.sessionId = undefined;
    this.host = undefined;
    this.scheduled = false;
    this.foreground.clear();
    // Never dispose the process host, CLI client, or a headless consumer here.
  }

  async execute(params: ExecuteParams, signal?: AbortSignal, guard?: (target: ExecutionTarget) => boolean): Promise<ExecutionReply> {
    const { host, ctx, sessionId } = this.requireSession();
    if (!params.code.trim()) throw new Error("code must be nonempty.");
    const ms = params.yield_ms ?? DEFAULT_YIELD_MS;
    if (!Number.isInteger(ms) || ms < 0 || ms > MAX_YIELD_MS) throw new Error(`yield_ms must be an integer from 0 to ${MAX_YIELD_MS}.`);
    const f = this.resolveNotebook(params);
    const original = targetOf(f);
    const isCurrent = () => this.ctx === ctx && this.sessionId === sessionId && this.deps.followed().some(o => o.notebook === f.notebook && o.connection === "connected" && o.notebook.ready && sameKernel(targetOf(o), original)) && !busyCells(f).length;
    this.assertNotBusy(f);
    const acquired = await this.deps.acquireTarget(f);
    const target: ExecutionTarget = { ...original, url: acquired.url, sessionId: acquired.sessionId, notebookId: acquired.notebookId, runtimeId: acquired.runtimeId };
    // A nested guard records a specific refusal before a native handle exists.
    if (guard && !guard(target)) throw new Error("Notebook target or nested arguments changed; nothing was submitted.");
    if (!sameKernel(target, original) || !isCurrent()) throw new Error("Notebook session changed or kernel is busy; nothing was submitted.");
    this.assertNotBusy(f);
    const command = this.deps.command(f, this.config, ctx.cwd);
    const id = (this.deps.id ?? randomUUID)();
    const owner = this.register(id, target);
    const subscribed = params.subscribe !== false && this.config.completion.mode !== "off";
    this.foreground.add(id);
    let r: ExecutionRecord;
    try {
      r = host.start({ id, owner, target, code: params.code, label: params.label?.trim() || "Python execution", command: [...command.command], cwd: command.cwd, subscribed, isCurrent: () => isCurrent() && (!guard || guard(target)) && this.anchors().has(owner.anchorId) && !this.records().some(other => other.id !== id && other.kind === "execute" && !terminal(other) && sameTarget(other.target, target)) });
    } catch (error) {
      this.foreground.delete(id);
      throw error;
    }
    this.deps.engage(f);
    // The kernel accepted new work, so earlier runs on this notebook ended; one with no news was a plain success.
    for (const other of this.records()) if (other.id !== id && sameServer(other.target.url, target.url) && other.target.canonicalPath === target.canonicalPath
      && terminal(other) && other.detached && other.delivery === "pending" && other.notification !== "none" && !this.foreground.has(other.id)
      && !hasNews(other, host.shownMark(other.id))) this.claim(host, other);
    this.persist(r);
    // Abort/yield affects only this foreground wait, never ownership or the CLI.
    // The wait also ends when the user sends a message; the run itself is never stopped.
    const stop = new AbortController();
    const relay = () => stop.abort();
    if (signal?.aborted) stop.abort(); else signal?.addEventListener("abort", relay, { once: true });
    const poll = setInterval(() => { if (ctx.hasPendingMessages?.() === true) stop.abort(); }, 250);
    try {
      const done = await host.waitForResult(id, ms, stop.signal);
      if (done) {
        host.markInline(id);
        r = host.get(owner, id);
      } else {
        host.markDetached(id);
        r = host.get(owner, id);
      }
    } finally {
      clearInterval(poll);
      signal?.removeEventListener("abort", relay);
      this.foreground.delete(id);
      this.changed();
    }
    return this.recordReply(r);
  }

  async watch(selector: ExecutionSelector = {}): Promise<ExecutionReply> {
    const { host, ctx, sessionId } = this.requireSession();
    const f = this.resolveNotebook(selector);
    const target = targetOf(f);
    const existing = this.records().find(r => !terminal(r) && sameKernel(r.target, target));
    if (existing) {
      const current = existing.notification === "none" && this.config.completion.mode !== "off" ? host.subscribe(existing.owner, existing.id) : existing;
      this.persist(current);
      this.changed();
      return this.recordReply(current);
    }
    const id = (this.deps.id ?? randomUUID)();
    const owner = this.register(id, target);
    // Read-only observation of the existing captured session; no acquireTarget.
    const r = await host.watch({ id, owner, target, seedBusyCells: busyCells(f), subscribed: this.config.completion.mode !== "off" });
    if (this.ctx !== ctx || this.sessionId !== sessionId) return reply("Watch remains owned by its originating session.", { id, state: r?.state ?? "unknown" });
    if (!r) return reply(`No active execution was observed; nothing was subscribed.${this.disabled()}`, { state: "unknown", subscribed: false });
    if (!this.anchors().has(r.owner.anchorId) || r.owner.sessionId !== sessionId) throw new Error("Execution belongs to another branch; nothing was subscribed here.");
    this.persist(r);
    this.changed();
    return this.recordReply(r);
  }

  status(id?: string): ExecutionReply {
    const { host } = this.requireSession();
    if (id) {
      const r = this.owned(id);
      // This status announces the terminal result and its evidence path, so claim its pending completion.
      if (!terminal(r) || !r.detached || r.delivery !== "pending" || r.notification === "none") return this.recordReply(r);
      this.claim(host, r);
      return this.recordReply(host.get(r.owner, r.id));
    }
    const records = this.records();
    return reply(`${records.length ? records.map(r => `${r.id}: ${r.label} · ${r.state} · ${r.notification === "none" ? "not subscribed" : "subscribed"} · ${r.target.canonicalPath}`).join("\n") : "No marimo executions in this session/branch."}${this.disabled()}`, { records });
  }

  /** Read evidence only. Pages never mark an execution shown, claim a result, or rearm delivery. */
  output(id: string, stream: OutputStream, offset: number, limit: number): ExecutionReply {
    const current = this.currentRecord(id);
    const r = current ?? this.savedTerminal(id);
    if (!r) throw new Error(`Unknown marimo execution in this session/branch: ${id}`);
    const { text, ...outputView } = readExecutionOutput(r, stream, offset, limit);
    const end = outputView.nextOffset ?? outputView.totalRetainedCodePoints;
    const next = outputView.nextOffset === null ? "None (end of retained text)." : `${outputView.nextOffset}; ${executionOutputCall(id, stream, outputView.nextOffset, limit)}`;
    const header = [`${id}: ${r.label} · ${r.state}${current ? "" : " (saved terminal evidence)"}\n${r.target.canonicalPath}`,
      `${stream} offset ${offset}–${end} (end exclusive); retained length: ${outputView.totalRetainedCodePoints} Unicode code points.`,
      `Retention loss: ${outputView.retentionLossBytes} earlier bytes (no longer available).`, `Next offset: ${next}`,
      terminal(r) ? "" : "Live retained tail; offsets can shift as output arrives.",
      r.state === "unknown" ? "Do not retry an unknown outcome automatically." : ""].filter(Boolean).join("\n");
    return { content: [{ type: "text", text: header }, { type: "text", text }],
      details: { id, label: r.label, notebook: r.target.canonicalPath, state: r.state, startedAt: r.startedAt, endedAt: r.endedAt, outputView, historical: !current } };
  }

  /** Current branch records only; no session-history scan or authority change. */
  compactionRecords(): ExecutionRecord[] { return this.records(); }

  unsubscribe(id: string): ExecutionReply {
    const { host } = this.requireSession();
    const r = this.owned(id);
    const updated = host.unsubscribe(r.owner, id);
    this.persist(updated);
    return reply(`Stopped watching ${id}; Python execution was not interrupted.${this.disabled()}`, { ...updated, subscribed: false });
  }

  activity(f: Followed): ExecutionActivity {
    if (!this.host || !this.sessionId) return { running: false, detail: [] };
    const target = targetOf(f);
    const records = this.displayRecords().filter(r => sameServer(r.target.url, target.url) && r.target.canonicalPath === target.canonicalPath);
    const active = records.filter(r => !terminal(r));
    const latest = records.find(r => r.kind === "execute" && terminal(r));
    const failed = latest && latest.state !== "succeeded" ? latest : undefined;
    return {
      running: active.length > 0,
      startedAt: active.length ? Math.min(...active.map(r => r.startedAt)) : latest?.startedAt,
      detail: [...(active.some(r => r.kind === "execute") && !busyCells(f).length ? ["executing Python"] : []), ...(active.some(r => r.notification !== "none") ? ["resume armed"] : [])],
      failed: !!failed, endedAt: latest?.endedAt, summary: latest?.summary,
    };
  }

  private requireSession(): { ctx: ExecutionContext; host: ExecutionHost; sessionId: string } {
    if (!this.ctx || !this.host || !this.sessionId || this.ctx.sessionManager.getSessionId() !== this.sessionId) throw new Error("Persistent session identity is required for marimo background execution.");
    return { ctx: this.ctx, host: this.host, sessionId: this.sessionId };
  }

  private anchors(): Set<string> {
    return new Set(this.ctx?.sessionManager.getBranch().map(e => e.id) ?? []);
  }

  private displayAnchors(): Set<string> {
    const sm = this.ctx?.sessionManager;
    if (!sm) return new Set();
    const leaf = sm.getLeafId();
    if (!this.branchIds || this.branchIds.leaf !== leaf) this.branchIds = { leaf, ids: new Set(sm.getBranch().map(e => e.id)) };
    return this.branchIds.ids;
  }

  private displayRecords(): readonly Readonly<ExecutionRecord>[] {
    return this.host && this.sessionId && this.ctx?.sessionManager.getSessionId() === this.sessionId ? [...this.host.view(this.sessionId, this.displayAnchors())].reverse().sort((a, b) => b.startedAt - a.startedAt) : [];
  }

  private records(): ExecutionRecord[] {
    return this.host && this.sessionId && this.ctx?.sessionManager.getSessionId() === this.sessionId ? this.host.list(this.sessionId, this.anchors()).reverse().sort((a, b) => b.startedAt - a.startedAt) : [];
  }

  private currentRecord(id: string): ExecutionRecord | undefined {
    const { host } = this.requireSession();
    const r = this.records().find(r => r.id === id);
    return r && host.get(r.owner, id);
  }

  private owned(id: string): ExecutionRecord {
    const r = this.currentRecord(id);
    if (!r) throw new Error(`Unknown marimo execution in this session/branch: ${id}`);
    return r;
  }

  private savedTerminal(id: string): ExecutionRecord | undefined {
    const { ctx, sessionId } = this.requireSession();
    // Model-visible ancestry may have been compacted. Check ownership against
    // the raw branch and never import a historical record back into the host.
    const branch = ctx.sessionManager.getBranch();
    const anchors = new Set(branch.map(e => e.id));
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i]!;
      anchors.delete(entry.id); // An owning anchor must precede its snapshot.
      if (entry.type !== "custom" || entry.customType !== EXECUTION_ENTRY || object(object(entry.data)?.record)?.id !== id) continue;
      const r = snapshotRecord(entry.data, sessionId, anchors);
      if (r && terminal(r) && boundedStream(r.stdout) && boundedStream(r.stderr)) return r;
    }
  }

  resolveNotebook(selector: ExecutionSelector): Followed {
    const connected = this.followed.filter(f => f.connection === "connected" && f.notebook.ready && (!selector.url || sameServer(selector.url, f.attachment.url)));
    let matches: Followed[];
    if (selector.notebook) {
      const requested = selector.notebook;
      const absolute = this.ctx ? resolve(this.ctx.cwd, requested) : requested;
      // A path through a symlink (macOS /tmp is /private/tmp) names the notebook by its canonical path.
      let real = absolute;
      let onDisk = false;
      try { real = realpathSync(absolute); onDisk = true; } catch { /* not on disk: compare as given */ }
      matches = connected.filter(f => [requested, absolute, real].some(p => f.canonicalPath === p || f.attachment.path === p));
      // A bare file name means the one in the working directory when it has one (another worktree's
      // copy of the same notebook is not it); only otherwise a followed notebook of that name.
      if (!matches.length && !onDisk && basename(requested) === requested) matches = connected.filter(f => basename(f.attachment.path) === requested || basename(f.canonicalPath ?? "") === requested);
    } else matches = connected.filter(f => f.engaged);
    if (matches.length === 1) return matches[0]!;
    const candidates = (matches.length ? matches : connected).map(f => `${f.canonicalPath ?? f.attachment.path} (${f.attachment.url})`).join("\n");
    throw new Error(`${matches.length > 1 ? "Ambiguous notebook; select a full path and, if needed, url." : "No matching engaged, connected notebook. Pass notebook as the notebook file's path (absolute, or relative to the working directory): Pi opens it, starting a server if none serves it."}${candidates ? `\nCandidates:\n${candidates}` : ""}`);
  }

  private assertNotBusy(f: Followed): void {
    const target = targetOf(f);
    if (busyCells(f).length || this.records().some(r => r.kind === "execute" && !terminal(r) && sameServer(r.target.url, target.url) && r.target.canonicalPath === target.canonicalPath)) throw new Error("Kernel is busy; use marimo_watch to subscribe without sending more Python.");
  }

  private register(id: string, target: ExecutionTarget): ExecutionOwner {
    const { ctx, sessionId } = this.requireSession();
    this.pi.appendEntry(EXECUTION_ENTRY, { version: 1, kind: "registration", id, sessionId, target });
    const anchorId = ctx.sessionManager.getLeafId();
    const entry = ctx.sessionManager.getBranch().find(e => e.id === anchorId);
    const data = entry?.type === "custom" ? entry.data as { kind?: string; id?: string; sessionId?: string } : undefined;
    if (!anchorId || entry?.type !== "custom" || entry.customType !== EXECUTION_ENTRY || data?.kind !== "registration" || data.id !== id || data.sessionId !== sessionId) throw new Error("Could not persist execution ownership; nothing was submitted.");
    return { sessionId, anchorId };
  }

  private syncPolicy(): void {
    if (!this.host || !this.ctx || !this.sessionId) return;
    const enabled = this.config.completion.mode === "all";
    const anchors = this.anchors();
    if (this.policy && (!enabled || !anchors.has(this.policy.anchorId))) {
      const old = this.policy;
      this.policy = undefined;
      this.host.observeAll(old, [], false);
    }
    if (!enabled) return;
    if (!this.policy) {
      this.pi.appendEntry(EXECUTION_ENTRY, { version: 1, kind: "policy", sessionId: this.sessionId });
      const anchorId = this.ctx.sessionManager.getLeafId();
      const entry = this.ctx.sessionManager.getBranch().find(e => e.id === anchorId);
      const data = entry?.type === "custom" ? entry.data as { kind?: string; sessionId?: string } : undefined;
      if (!anchorId || entry?.type !== "custom" || entry.customType !== EXECUTION_ENTRY || data?.kind !== "policy" || data.sessionId !== this.sessionId) throw new Error("Could not persist completion policy ownership.");
      this.policy = { sessionId: this.sessionId, anchorId };
    }
    const targets = this.followed.filter(f => f.engaged && f.connection === "connected" && f.notebook.ready).map(targetOf);
    this.host.observeAll(this.policy, targets, true);
  }

  private disabled(): string { return this.config.completion.mode === "off" ? `\n${offNotice}` : ""; }

  private recordReply(r: ExecutionRecord): ExecutionReply {
    this.host?.markShown(r.id, shownMark(r));
    const subscribed = r.notification !== "none" && this.config.completion.mode !== "off";
    const { content, retainedText, outputView } = formatExecutionReceipt(r, { now: Date.now(), notice: this.config.completion.mode === "off" ? offNotice : undefined });
    return reply(content, { ...r, subscribed, notebook: r.target.canonicalPath, retainedText, outputView });
  }

  private persist(r: ExecutionRecord): void {
    if (!this.ctx || r.owner.sessionId !== this.sessionId || !this.anchors().has(r.owner.anchorId)) return;
    // Output chunks do not make session entries: only lifecycle/intent changes do.
    const fingerprint = JSON.stringify([r.state, r.notification, r.delivery, r.startedAt, r.endedAt, r.detached]);
    if (this.fingerprints.get(r.id) === fingerprint) return;
    this.pi.appendEntry(EXECUTION_ENTRY, { version: 1, kind: "snapshot", record: r });
    this.fingerprints.set(r.id, fingerprint);
  }

  private changed(notify = false): void {
    if (!this.ctx || !this.host) return;
    for (const r of this.records()) this.persist(r);
    if (notify) this.deps.onChange?.();
    if (this.scheduled) return;
    this.scheduled = true;
    const generation = this.generation;
    queueMicrotask(() => {
      if (generation !== this.generation) return;
      this.scheduled = false;
      this.deliver();
    });
  }

  private claim(host: ExecutionHost, r: ExecutionRecord): void {
    host.markQueued(r.id);
    host.markDelivered(r.id);
    this.ledger.add(completionId(r.id));
    this.persist(host.get(r.owner, r.id));
  }

  private pending(): ExecutionRecord[] {
    return this.records().filter(r => terminal(r) && r.delivery === "pending" && !this.foreground.has(r.id) && r.detached && !this.failedDelivery.has(r.id));
  }

  private deliver(): void {
    if (!this.ctx || !this.host) return;
    const host = this.host;
    const busy = this.deps.agentBusy?.() === true;
    const pending = this.pending();
    const batch: ExecutionRecord[] = [];
    for (const r of pending) {
      if (this.ledger.has(completionId(r.id))) { host.markQueued(r.id); host.markDelivered(r.id); continue; }
      if (this.config.completion.mode === "off" || r.notification === "none") { host.unsubscribe(r.owner, r.id); continue; }
      // A busy agent hears only news now; the rest waits for supersession, a status read, or the end of its turn.
      if (busy && !hasNews(r, host.shownMark(r.id))) continue;
      this.persist(r); // Terminal result precedes the nontransactional enqueue.
      host.markQueued(r.id);
      const queued = host.get(r.owner, r.id);
      this.persist(queued);
      if (queued.delivery === "queued") batch.push(queued);
    }
    if (!batch.length) return;
    const ids = batch.map(r => completionId(r.id));
    const headline = batch.map(r => `${r.id}: ${r.state}`).join("\n");
    const receipts = batch.map(r => formatExecutionReceipt(r, { announced: host.shownMark(r.id) }));
    const content = `${headline}\n\n${receipts.map(r => r.content).join("\n\n")}`;
    const retainedText = receipts.map(r => r.retainedText).join("\n\n");
    try {
      this.pi.sendMessage({ customType: COMPLETION_MESSAGE, content, display: true, details: { version: 2, ids, executions: batch.map(descriptor), retainedText } }, { deliverAs: "steer", triggerTurn: true });
    } catch {
      // Keep queued metadata recoverable. A host change callback is already queued;
      // block it from retrying indefinitely. beforeTurn/rebind may retry safely.
      for (const r of batch) this.failedDelivery.add(r.id);
      return;
    }
    // Idle/direct senders may have persisted immediately. Busy Pi steering queues are acknowledged by message_end.
    for (const entry of this.ctx.sessionManager.getBranch()) if (entry.type === "custom_message") {
      this.messageDelivered({ role: "custom", customType: entry.customType, details: entry.details });
    }
  }
}

/** Factory-safe: registration only. ExecutionSession.start initializes the process host. */
export function registerExecutionTools(pi: Pick<ExtensionAPI, "registerTool">, session: ExecutionSession, guardNativeCall?: (id: string, params: ExecuteParams, signal?: AbortSignal) => ((target: ExecutionTarget) => boolean) | undefined): void {
  const selector = {
    notebook: Type.Optional(Type.String({ description: "Notebook path (or unambiguous file name of a followed one). A notebook not followed yet is opened first: a waiting server gets its kernel, else Pi starts a server with the project's marimo" })),
    url: Type.Optional(Type.String({ description: "Server URL to disambiguate the same notebook on different servers" })),
  };
  const guidelines = [
    "Use marimo_execute, not the marimo-pair skill's execute-code.sh or `marimo pair execute` in bash, to run Python in a notebook; the skill's workflow (code mode, help(cm) first) otherwise applies unchanged.",
    "To open a notebook, pass its file path as notebook to marimo_execute or marimo_cells: Pi starts its kernel, and a server with the project's marimo if none runs. Do not start marimo edit yourself or wait for a browser. To create a notebook, call marimo_cells apply with the new .py path and only create changes.",
    "marimo_execute supervises the official marimo pair execute CLI; it is transport, not a new notebook editing API. Follow the marimo-pair workflow and use marimo._code_mode for durable notebook changes, never direct .py edits.",
    "The dedicated first inspection is import marimo._code_mode as cm; help(cm). Run that by itself before other code-mode work.",
    "Never poll a busy kernel with Python or queue inspection behind a fit. Use marimo_watch to subscribe and marimo_execution to read results or unsubscribe. Yield/abort and unsubscribe do not interrupt Python. Never automatically retry an unknown outcome.",
    "Let marimo_execute wait for ordinary edits and checks; pass yield_ms: 0 only for long work you will not wait on, such as a fit while you do something else.",
  ];
  pi.registerTool({
    ...executionToolRenderers("execute"),
    name: "marimo_execute", label: "Execute Python", description: "Run Python in a marimo notebook's kernel through the official marimo CLI (marimo pair execute): the same scratchpad and code mode as the marimo-pair skill's execute-code.sh, which it replaces while pi-marimo is active. Pass notebook (path or file name) unless you already worked in exactly one; a notebook file that is not open yet is opened for you, with no browser and no server of your own needed. Waits up to 30 s for the result (yield_ms, at most 120000; it stops waiting early when the user sends a message), then returns a supervised execution handle. A subscribed handle reports back before your next step if the run failed or printed something new, otherwise when you finish your turn.",
    promptGuidelines: guidelines,
    parameters: Type.Object({ ...selector, code: Type.String({ minLength: 1 }), label: Type.Optional(Type.String()), subscribe: Type.Optional(Type.Boolean()), yield_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_YIELD_MS, description: "Milliseconds to wait for the result before returning a background handle (default 30000). 0 starts it in the background at once." })) }),
    execute: (id, params, signal) => session.execute(params, signal, guardNativeCall?.(id, params, signal)),
  });
  pi.registerTool({
    ...executionToolRenderers("watch"),
    name: "marimo_watch", label: "Watch execution", description: "Subscribe once to the currently observed notebook execution wave, including queued descendants and scratch work. Read-only: executes no Python, starts no server or kernel. No observed busy evidence means no subscription.",
    promptGuidelines: guidelines,
    parameters: Type.Object(selector),
    execute: (_id, params) => session.watch(params),
  });
  pi.registerTool({
    ...executionToolRenderers("execution"),
    name: "marimo_execution", label: "Execution status", description: "List this session/branch's executions or inspect one ID. Use view: output to page exact retained stdout or stderr, even while the kernel is busy. Unsubscribe changes notification intent only; Python is not interrupted.",
    promptGuidelines: guidelines,
    parameters: Type.Object({
      action: Type.Optional(Type.Union([Type.Literal("status"), Type.Literal("unsubscribe")])), id: Type.Optional(Type.String()),
      view: Type.Optional(Type.Union([Type.Literal("summary"), Type.Literal("output")], { description: "Default: summary. Output requires an ID and does not claim or change execution state." })),
      stream: Type.Optional(Type.Union([Type.Literal("stdout"), Type.Literal("stderr")], { description: "Default: stdout." })),
      offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Zero-based retained Unicode code point offset (default 0)." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_OUTPUT_LIMIT, description: `Maximum code points per page (default ${DEFAULT_OUTPUT_LIMIT}).` })),
    }),
    async execute(_id, params) {
      const offset = params.offset === undefined ? 0 : params.offset;
      const limit = params.limit === undefined ? DEFAULT_OUTPUT_LIMIT : params.limit;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a nonnegative safe integer.");
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_OUTPUT_LIMIT) throw new Error(`limit must be an integer from 1 to ${MAX_OUTPUT_LIMIT}.`);
      if (params.view === "output") {
        if (!params.id) throw new Error("output view requires an execution id.");
        if (params.action === "unsubscribe") throw new Error("output view is read-only; use a separate call to unsubscribe.");
        return session.output(params.id, params.stream ?? "stdout", offset, limit);
      }
      if (params.action === "unsubscribe") {
        if (!params.id) throw new Error("unsubscribe requires an execution id.");
        return session.unsubscribe(params.id);
      }
      return session.status(params.id);
    },
  });
}
