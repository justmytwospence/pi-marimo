// Bounded source operations. Every Python submission goes through Pi's native nested tool path.
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  assertSourceBound, buildCellOperationCode, HASH_PATTERN, KEY_PATTERN, MAX_CELLS,
  parseCellOperationReceipt, planCellOperation, resolveCell, sourceHash, type CellChange,
} from "./core/cell-operation.ts";
import type { ExecutionTarget } from "./core/execution.ts";
import type { Cell, NotebookState } from "./core/notebook.ts";
import { snapshotSections } from "./core/render.ts";
import type { Followed } from "./core/watcher.ts";
import { MAX_YIELD_MS, type ExecuteParams, type ExecutionReply, type ExecutionSelector } from "./executions.ts";
import { executionToolRenderers } from "./ui/execution-render.ts";

export const CODE_MODE_HELP = "import builtins as _pi_builtins; import marimo._code_mode as cm; _pi_builtins.help(cm)";
export interface CellOperationDependencies {
  /** The same connected/engaged selector used by marimo_execute. Never attach or launch here. */
  select(selector: ExecutionSelector): Followed;
  /** Live watcher state, not the execution session's debounced snapshot. */
  followed(): readonly Followed[];
  /** Read-only inspection uses the same engagement bookkeeping as a native submission. */
  engage(followed: Followed): void;
}

type CellParams = ExecutionSelector & {
  action: "inspect" | "apply"; cells?: string[]; includeCode?: boolean;
  changes?: CellChange[]; run?: string[]; yield_ms?: number;
};
type NestedContext = Pick<ExtensionToolContext, "executeTool">;
type NestedOutcome = Awaited<ReturnType<NestedContext["executeTool"]>>;
type CellReply = ExecutionReply & { isError?: boolean };
type Target = { notebook: NotebookState; identity: ExecutionTarget };
interface Pending {
  args: ExecuteParams;
  target: Target;
  generation: number;
  admitted?: string;
  checked?: boolean;
  rejected?: string;
}

const observed = "Last observed notebook document; no fresh Python evaluation was requested.";
const reactive = "marimo may run reactive descendants of explicitly selected cells. Observed status is not proof of successful computation.";
const race = "The source check is best-effort: another editor or process can change the notebook between the checked snapshot and marimo's commit.";
const targetOf = (followed: Followed): Target => ({
  notebook: followed.notebook,
  identity: { ...followed.attachment, canonicalPath: followed.canonicalPath ?? followed.attachment.path },
});
const samePublicTarget = (a: ExecutionTarget, b: ExecutionTarget): boolean => a.url === b.url && a.path === b.path &&
  a.canonicalPath === b.canonicalPath && a.sessionId === b.sessionId;
const sameIdentity = (a: ExecutionTarget, b: ExecutionTarget): boolean => samePublicTarget(a, b) && a.runtimeId === b.runtimeId;
// help(cm) can exceed the host's retained line count. The pydoc FILE footer
// identifies the same module when its leading package/module line is evicted.
const verifiedHelp = (stdout: string): boolean => /^\s+get_context\(/mu.test(stdout) && (
  /^Help on (?:package|module) marimo\._code_mode\b/mu.test(stdout) ||
  /^FILE\s*\n[^\n]*[\\/]marimo[\\/]_code_mode(?:[\\/]__init__)?\.py\s*$/mu.test(stdout)
);
const object = (v: unknown): Record<string, unknown> | undefined => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const textBlocks = (outcome: NestedOutcome): string => outcome.result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
const reply = (text: string, details: Record<string, unknown> = {}, isError = false): CellReply => ({
  content: [{ type: "text", text }], details, ...(isError ? { isError: true } : {}),
});
const beforeDispatch = (reason: string) => reply(`Notebook changes not submitted. ${reason}`, {}, true);

function status(notebook: NotebookState, cell: Cell) {
  return {
    id: cell.id, status: cell.status, stale: cell.stale, disabled: cell.disabled, editedNotRun: notebook.edited(cell),
    error: cell.error, blocked: cell.blocked,
  };
}

function relevantStatuses(notebook: NotebookState, selected: string[]) {
  const ids = new Set(selected);
  const queue = [...selected];
  // Traverse the last observed dependency graph, not a speculative graph of submitted source.
  for (const id of queue) for (const child of notebook.children(id)) if (!ids.has(child)) {
    ids.add(child);
    queue.push(child);
  }
  return {
    selected: selected.map(id => {
      const cell = notebook.cells.get(id);
      return cell ? status(notebook, cell) : { id, status: "not yet observed" };
    }),
    descendants: notebook.ordered().filter(cell => ids.has(cell.id) && !selected.includes(cell.id)).map(cell => status(notebook, cell)),
  };
}

/** Only the guarded native call's result can provide authoritative stdout/ID. */
function nativeEvidence(outcome: NestedOutcome, pending: Pending) {
  const details = object(outcome.result.details);
  const target = object(details?.target);
  if (!pending.admitted || !pending.checked || outcome.toolCall.id !== pending.admitted || outcome.toolCall.name !== "marimo_execute" ||
      details?.kind !== "execute" || typeof details.id !== "string" || !details.id || typeof details.stdout !== "string" ||
      typeof details.state !== "string" || !["starting", "running", "reconnecting", "succeeded", "failed", "interrupted", "unknown"].includes(details.state) ||
      // The host intentionally omits the CLI pairing credential from the returned record.
      !target || !samePublicTarget(pending.target.identity, target as unknown as ExecutionTarget)) return undefined;
  return { ...details, id: details.id, stdout: details.stdout, state: details.state };
}

export class CellOperations {
  private inspected = new WeakMap<NotebookState, ExecutionTarget>();
  private generation = 0;
  private pending = new Map<string, Pending>();
  constructor(private readonly deps: CellOperationDependencies) {}

  /** Call on shutdown and real target replacement, not on mere watcher refresh. */
  clearKernelInspections(): void {
    this.inspected = new WeakMap();
    this.generation++;
  }

  private isCurrent(target: Target, generation: number): boolean {
    return generation === this.generation && this.deps.followed().some(f =>
      f.notebook === target.notebook && f.connection === "connected" && f.notebook.ready &&
      sameIdentity(targetOf(f).identity, target.identity));
  }

  /**
   * Invoke at the native marimo_execute tool entry, AFTER Pi's validation/hooks.
   * Pass the returned predicate into native execution's already-existing target
   * currency check, on the acquired target and again immediately before spawn.
   * Ordinary native calls have no reservation and get undefined.
   */
  guardNativeCall(id: string, args: ExecuteParams, signal?: AbortSignal): ((target: ExecutionTarget) => boolean) | undefined {
    const pending = this.pending.get(id.slice(0, id.lastIndexOf("/")));
    if (!pending || !id.includes("/")) return undefined;
    const reject = (reason: string): never => { pending.rejected = reason; throw new Error(reason); };
    const argsMatch = () => Object.keys(args).length === Object.keys(pending.args).length &&
      Object.entries(pending.args).every(([key, value]) => args[key as keyof ExecuteParams] === value);
    if (pending.admitted || !argsMatch()) {
      return reject("Nested marimo_execute arguments changed or were dispatched more than once.");
    }
    if (signal?.aborted) return reject("Operation aborted before native dispatch.");
    if (!this.isCurrent(pending.target, pending.generation)) return reject("The selected notebook kernel changed before native dispatch.");
    pending.admitted = id;
    return target => {
      const matches = !signal?.aborted && argsMatch() && sameIdentity(pending.target.identity, target) && this.isCurrent(pending.target, pending.generation);
      if (matches) pending.checked = true;
      // Before the host accepts the call there is no native record to report.
      else if (!pending.checked) pending.rejected = "The target, nested arguments, or cancellation state changed before native submission.";
      return matches;
    };
  }

  private async nested(ctx: NestedContext, parent: string, args: ExecuteParams, target: Target, generation: number, signal?: AbortSignal) {
    if (this.pending.has(parent)) throw new Error("A nested call for this operation is already pending.");
    const reservation: Pending = { args: { ...args }, target, generation };
    this.pending.set(parent, reservation);
    try {
      // Hooks may mutate their validated input in place. Keep a separate expected copy.
      const outcome = await ctx.executeTool("marimo_execute", { ...args }, { signal });
      return { outcome, reservation, evidence: nativeEvidence(outcome, reservation) };
    } finally {
      this.pending.delete(parent);
    }
  }

  private inspect(f: Followed, params: CellParams): CellReply {
    if (params.changes !== undefined || params.run !== undefined || params.yield_ms !== undefined) throw new Error("changes, run and yield_ms are apply-only.");
    const nb = f.notebook;
    const ordered = nb.ordered();
    const { identity } = targetOf(f);
    const prompt = `${observed}\nNotebook: ${identity.canonicalPath} (${identity.url}, session ${identity.sessionId})`;
    if (!params.cells?.length) {
      const { notebooks } = snapshotSections([{ notebook: nb, attachment: f.attachment }]);
      this.deps.engage(f);
      return reply(`${prompt}\n${notebooks[0]!.lines.join("\n")}`);
    }
    if (params.cells.length > MAX_CELLS) throw new Error(`Inspect accepts at most ${MAX_CELLS} cell IDs or names.`);
    const selected = [...new Set(params.cells.map(ref => resolveCell(ordered, ref)))];
    if (params.includeCode) assertSourceBound(selected.map(cell => cell.code));
    const ids = new Set(selected.map(cell => cell.id));
    const refs = new Map<string, string[]>();
    for (const [name, users] of nb.usedBy) for (const id of users) if (ids.has(id)) {
      const names = refs.get(id) ?? [];
      names.push(name);
      refs.set(id, names);
    }
    const cells = selected.map(cell => ({
      ...status(nb, cell), name: cell.name, hash: sourceHash(cell.code), definitions: nb.defs.get(cell.id) ?? [],
      references: (refs.get(cell.id) ?? []).sort(), section: nb.sectionPath(cell.id), directlyAffectedDescendants: nb.children(cell.id),
      ...(params.includeCode ? { code: cell.code } : {}),
    }));
    this.deps.engage(f);
    return reply(`${prompt}\n${JSON.stringify(cells, null, 2)}`, { cells });
  }

  async execute(id: string, params: CellParams, ctx: NestedContext, signal?: AbortSignal): Promise<CellReply> {
    if (params.action === "apply" && signal?.aborted) return beforeDispatch("Operation aborted.");
    let f: Followed;
    try { f = this.deps.select(params); }
    catch (error) {
      if (params.action === "apply") return beforeDispatch(String(error instanceof Error ? error.message : error));
      throw error;
    }
    if (params.action === "inspect") return this.inspect(f, params);
    const target = targetOf(f), generation = this.generation;
    const selector = { notebook: target.identity.canonicalPath, url: target.identity.url };
    let plan: ReturnType<typeof planCellOperation>;
    try {
      if (params.cells !== undefined || params.includeCode !== undefined) throw new Error("cells and includeCode are inspect-only.");
      if (!params.changes) throw new Error("Apply requires changes.");
      if (params.yield_ms !== undefined && (!Number.isInteger(params.yield_ms) || params.yield_ms < 0 || params.yield_ms > MAX_YIELD_MS)) throw new Error(`yield_ms must be an integer from 0 to ${MAX_YIELD_MS}.`);
      const ordered = f.notebook.ordered();
      if (ordered.length !== f.notebook.order.length || new Set(f.notebook.order).size !== ordered.length) throw new Error("The observed notebook document is incomplete; inspect after it refreshes.");
      plan = planCellOperation(ordered, params.changes, params.run);
    } catch (error) { return beforeDispatch(error instanceof Error ? error.message : String(error)); }
    const inspected = this.inspected.get(target.notebook);
    if (!inspected || !sameIdentity(inspected, target.identity)) {
      if (signal?.aborted) return beforeDispatch("Operation aborted.");
      try {
        // Use the full native wait window -- never queue apply behind an unfinished help call.
        const help = await this.nested(ctx, id, { ...selector, code: CODE_MODE_HELP, label: "Inspect code mode", yield_ms: MAX_YIELD_MS, subscribe: false }, target, generation, signal);
        if (help.outcome.isError || help.outcome.result.isError || help.evidence?.state !== "succeeded" || !verifiedHelp(help.evidence.stdout)) {
          const reason = help.reservation.rejected ?? (help.evidence?.state === "succeeded" && !help.outcome.isError
            ? "No verified help(cm) output was retained." : textBlocks(help.outcome));
          return reply(`Notebook changes not submitted. The required code-mode inspection did not succeed.${reason ? `\n${reason}` : ""}`, help.evidence ?? {}, true);
        }
      } catch (error) { return beforeDispatch(`Code-mode inspection could not be verified: ${String(error)}`); }
      if (signal?.aborted || !this.isCurrent(target, generation)) return beforeDispatch("Operation aborted or the selected notebook kernel changed during code-mode inspection.");
      this.inspected.set(target.notebook, target.identity);
    }
    const receiptId = randomUUID();
    const code = buildCellOperationCode(plan, receiptId);
    if (signal?.aborted || !this.isCurrent(target, generation)) return beforeDispatch("Operation aborted or the selected notebook kernel changed.");
    let result: Awaited<ReturnType<CellOperations["nested"]>>;
    try {
      result = await this.nested(ctx, id, { ...selector, code, label: "Apply guarded cell changes", ...(params.yield_ms === undefined ? {} : { yield_ms: params.yield_ms }) }, target, generation, signal);
    } catch (error) {
      return reply(`Source effects unconfirmed. Do not retry automatically.\n${race}\n${String(error)}`, {}, true);
    }
    const { outcome, reservation, evidence } = result;
    const diagnostics = textBlocks(outcome);
    if (reservation.rejected || (!reservation.admitted && outcome.isError && outcome.durationMs === undefined)) {
      return beforeDispatch(reservation.rejected ?? diagnostics);
    }
    if (!evidence) return reply(`Source effects unconfirmed. No matching native execution result was available. Do not retry automatically.\n${race}${diagnostics ? `\n${diagnostics}` : ""}`, {}, true);
    const metadata: Record<string, unknown> = { ...evidence };
    const source = parseCellOperationReceipt(evidence.stdout, plan, receiptId);
    const failed = outcome.isError || outcome.result.isError || ["failed", "interrupted", "unknown"].includes(evidence.state);
    let summary: string;
    if (evidence.state === "failed" && !evidence.stdout && typeof metadata.summary === "string" && /^Nothing was submitted[.:]/u.test(metadata.summary)) {
      summary = "Notebook changes not submitted.";
    } else if (source.source === "conflict") {
      summary = "Confirmed source conflict; no notebook changes applied.";
    } else if (source.source === "confirmed") {
      metadata.sourceEffects = source.effects;
      summary = `Confirmed source effects (canonical SHA-256):\n${source.effects.map(effect => effect.kind === "edit"
        ? `- edit ${effect.id}: ${effect.hash}` : `- create ${effect.key} → ${effect.id}: ${effect.hash}`).join("\n")}`;
      if (source.runSkipped) summary += `\nNo cells queued for the explicit run: ${source.runSkipped}.`;
      else if (!plan.run.length) summary += "\nNo run requested.";
      else {
        const selected = plan.run.map(ref => "id" in ref ? ref.id : source.effects.find(effect => effect.kind === "create" && effect.key === ref.key)!.id);
        summary += `\nExplicit run targets: ${selected.join(", ")}. ${reactive}`;
        if (this.isCurrent(target, generation)) {
          const statuses = relevantStatuses(target.notebook, selected);
          metadata.observedRunStatus = statuses;
          summary += `\nLast observed statuses (may predate the run): ${JSON.stringify(statuses)}`;
        }
      }
    } else {
      summary = "Source effects unconfirmed. Inspect the notebook before continuing; do not retry automatically.";
    }
    summary += `\n${race}\nNative Python execution: ${evidence.id} · ${evidence.state}.`;
    if (["starting", "running", "reconnecting"].includes(evidence.state)) summary += " Use marimo_execution with this ID for the result; do not resubmit.";
    if (evidence.state === "unknown") summary += " Do not retry an unknown outcome automatically.";
    // Suppress only the exact, validated protocol lines from the model-facing native preview.
    // The real execution keeps its original retained evidence, even when there is no acknowledgement.
    const protocolLines = new Set(evidence.stdout.split("\n").filter(line => line.startsWith(`pi-marimo-cell-operation-${receiptId}:`)));
    const clean = source.source === "unconfirmed" ? diagnostics : diagnostics.split("\n").filter(line => !protocolLines.has(line)).join("\n");
    metadata.retainedText = `${summary}\n\n${typeof metadata.retainedText === "string" ? metadata.retainedText : diagnostics}`;
    return reply(`${summary}${clean ? `\n\n${clean}` : ""}`, metadata, failed || source.source === "conflict" ||
      source.source === "confirmed" && !!source.runSkipped || source.source === "unconfirmed" && evidence.state === "succeeded");
  }
}

/** Factory-safe: the native execution tool must be registered first. */
export function registerCellOperations(pi: Pick<ExtensionAPI, "registerTool">, operations: CellOperations): void {
  const selector = {
    notebook: Type.Optional(Type.String({ description: "Notebook path (or unambiguous file name of a followed one). A notebook not followed yet is opened first, starting a server if needed; a missing .py path is created as a new notebook when the call is an apply of only creates" })),
    url: Type.Optional(Type.String({ description: "Server URL to disambiguate the same notebook on different servers" })),
  };
  const refs = () => Type.Array(Type.String({ minLength: 1 }), { maxItems: MAX_CELLS });
  const edit = Type.Object({ kind: Type.Literal("edit"), cell: Type.String({ minLength: 1 }), expectedHash: Type.String({ pattern: HASH_PATTERN }), code: Type.String() }, { additionalProperties: false });
  const create = Type.Object({
    kind: Type.Literal("create"), key: Type.String({ pattern: KEY_PATTERN }), code: Type.String(),
    before: Type.Optional(Type.String({ minLength: 1 })), after: Type.Optional(Type.String({ minLength: 1 })), hideCode: Type.Optional(Type.Boolean()),
  }, { additionalProperties: false });
  pi.registerTool({
    renderResult: executionToolRenderers("execution").renderResult,
    name: "marimo_cells", label: "Notebook cells",
    description: "Inspect the last observed notebook document without running Python, or apply one guarded batch of up to eight source edits/creates through marimo code mode. Inspect for the exact source hash before editing. Apply never runs cells unless run explicitly names edited IDs or create keys. An explicit run may trigger reactive descendants, and is skipped if marimo might implicitly execute an unselected ancestor. Source acknowledgement is separate from computation. Source checks are best-effort: another editor or process can change the notebook between the checked snapshot and marimo's commit.",
    promptGuidelines: [
      "Use marimo_cells for bounded notebook source inspection, guarded edits/creates, and explicit selected runs. Inspect with includeCode when reading or replacing a cell's body. Save-only is the default; do not assume a run is cheap.",
      "Use marimo_execute for exploratory Python and notebook operations outside marimo_cells; keep scientific choices with the conversation. Inspect current rendered charts with marimo_chart.",
    ],
    parameters: Type.Object({
      ...selector, action: Type.Union([Type.Literal("inspect"), Type.Literal("apply")]),
      cells: Type.Optional(refs()), includeCode: Type.Optional(Type.Boolean()),
      changes: Type.Optional(Type.Array(Type.Union([edit, create]), { minItems: 1, maxItems: MAX_CELLS, description: "Required for apply. Omit for inspect." })),
      run: Type.Optional(refs()), yield_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_YIELD_MS })),
    }, { additionalProperties: false }),
    execute: (id, params, signal, _update, ctx) => operations.execute(id, params, ctx, signal),
  });
}
