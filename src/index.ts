// pi-marimo: keeps Pi aware of the marimo notebook you are working in.
//
// - Footer: a status per notebook this session uses, `marimo: <file> · running <section> (12s) ·
//   2 queued · 1 error`, through ctx.ui.setStatus("marimo", ...), then "marimo-2", "marimo-3", ...
//   in file order, so each gets its own line in footers that lay them out (pi-status-footer) and
//   all show in Pi's own footer. A running server whose notebook is open in no browser gets a
//   `not open` line too, its name an OSC 8 link that a click opens (waiting.ts); `/marimo open` is
//   the keyboard path.
// - Session scope: footer, Lens and context cover only the notebooks this session uses (pinned, or
//   worked in by its agent through marimo-pair, saved with the session). Other notebooks open under
//   the cwd, such as one another session in this checkout works in, get a one-line mention in context.
// - Context: the notebooks' state, taken when you send a prompt, is added right after it as a hidden
//   session message (before_agent_start), only when it differs from the last one the model still
//   sees. It is never moved or removed, so the prompt cache stays valid.
// - /marimo: pin notebooks, follow every notebook under the cwd, or turn it off.
// - marimo-lens (core/lens.ts): open selections enter the context and get their own status
//   (`marimo-lens`); a new one made while Pi is idle is offered as the next prompt through
//   pi-next-prompt (`prompt:offer`).
// - herdr (through pi-herdr): when a turn ends with a cell the agent started still running, the pane
//   token `marimo` says what runs until the kernel goes quiet, then a notification says it finished
//   (herdr.ts).
// - pi-bg: a busy notebook is outside work `bg_wait marimo:<path>` can wait on, pi-bg tasks that serve
//   or drive a followed notebook get its kernel state (bg:annotate), and a run a pi-bg
//   job drives (and will wake the agent about) gets no separate "finished" notification (bg.ts).

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BgBridge } from "./bg.ts";
import { busy as kernelBusy, KernelHold } from "./core/hold.ts";
import { ambiguityNote, lensLines, lensStatusText, relativePath, shortWhere, snapshot, snapshotSections, STATE_TAG, statusParts, statusText } from "./core/render.ts";
import { captureContext, contextMessage, type ContextMode } from "./core/context.ts";
import { notebookCompactionContext } from "./core/compaction-context.ts";
import { captureConnectionDiagnostics, connectionDiagnostics } from "./core/connection-diagnostics.ts";
import { basename, within } from "./core/io.ts";
import { nodeIo } from "./core/node-io.ts";
import { ownExecutions, stripScratchLens } from "./core/execution.ts";
import { outputLeaves, type CellOutput } from "./core/output.ts";
import { COMPLETION_MESSAGE, EXECUTIONS_MESSAGE, ExecutionSession, normalizeExecutionConfig, registerExecutionTools } from "./executions.ts";
import { CellOperations, registerCellOperations } from "./cells.ts";
import { registerExecutionMessageRenderers } from "./ui/execution-render.ts";
import { EditCellService, pythonJson, type EditorSession, type SaveReceipt, type ScratchExecute } from "./core/edit-cell.ts";
import { PackageClient } from "./core/packages.ts";
import { InlineEditorManager } from "./ui/inline-editor.ts";
import { pairDispatchTargets, pairTargets, sameServer } from "./core/touch.ts";
import { MarimoWatcher, type Mode, type Waiting, parseMode } from "./core/watcher.ts";
import { PairInbox } from "./core/pair-inbox.ts";
import { HerdrHold } from "./herdr.ts";
import { ACTIVITY_CHANGED, ACTIVITY_GONE, ACTIVITY_HOST, ACTIVITY_SECTION, stoppable } from "./activity.ts";
import { FULL_SCREEN } from "./frame.ts";
import { interruptKernel, runCells, runScratch, setUiValues, startRuntime } from "./core/kernel.ts";
import { callFunction, downloadCsv, fileText } from "./core/table-rpc.ts";
import { cellTitle } from "./ui/titles.ts";
import { WidgetSender } from "./ui/widgets.ts";
import { markCell, unmarkSelection } from "./ui/lens-mark.ts";
import { askMessage } from "./ask.ts";
import { requestEditorFactory } from "./editor-contract.ts";
import type { Cell, NotebookState } from "./core/notebook.ts";
import { PillView } from "./pill.ts";
import { notebookKey } from "./ui/identity.ts";
import { NotebookSource, notebookUrl, type Unopened } from "./ui/source.ts";
import { openUrl, waitingStatus, waitingUrl } from "./waiting.ts";
import { NotebookView, type ViewActions, type ViewState } from "./ui/view.ts";
import { NotebookSplit } from "./ui/split.ts";
import { getKeybindings, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { ChatChart, type ChartEntry, disposeCharts, latestChart } from "./ui/chat-chart.ts";
import { Painter } from "./ui/painter.ts";
import { stopSharedChrome } from "./core/chrome.ts";
import { MermaidRenderer } from "./core/mermaid.ts";
import { SyntaxHighlighter } from "./ui/syntax.ts";
import { stopSharedPlotly } from "./core/plotly.ts";
import { type ChartRenderer, VegaRenderer } from "./core/vega.ts";
import { sharedPlotly } from "./core/plotly.ts";
import type { Followed } from "./core/watcher.ts";
import { loadConfig } from "./config.ts";
import { setIcons } from "./ui/glyphs.ts";
import { DEFAULT_VIEW_PREFERENCES, SessionPreferences } from "./ui/settings.ts";
import { closeSync, existsSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { NOTEBOOK_TEMPLATE, checkMarimoVersion, findNotebookFiles, ownServers, serverCommand } from "./servers.ts";
import { Type } from "typebox";

const ENTRY = "pi-marimo";
const STATUS_KEY = "marimo";
/** The status key of a notebook's footer line: `marimo`, then `marimo-2`, `marimo-3`, ... */
const statusKey = (i: number): string => (i === 0 ? STATUS_KEY : `${STATUS_KEY}-${i + 1}`);
// Open Lens selections get a status (and so a footer line) of their own.
const LENS_STATUS_KEY = "marimo-lens";
const OFFER_SOURCE = "pi-marimo";
const MESSAGE_TYPE = "pi-marimo-state";
const CHART_ENTRY = "pi-marimo-chart";
const REDIRECT = "pi-marimo: not run. With pi-marimo active, run marimo-pair code with marimo_execute, not execute-code.sh or `marimo pair execute` in bash: it runs the same Python (code mode included) in the notebook's kernel, tracks runs that outlive the call and resumes you when they finish.";
const PAIR_HINT = "pi-marimo: marimo_execute runs this same Python (code mode included) in the notebook's kernel without the shell. It tracks runs that outlive the call (marimo_watch, marimo_execution) and resumes you when they finish, and marimo_chart shows the user a cell's chart and gives you its picture (show: false to only look). Use them instead of execute-code.sh from here on.";
/** Besides the current notebook, the ones worked in during this many latest prompts are in full in context. */
const FULL_PROMPTS = 3;

/** `marimo.json` (config.ts: ~/.config/agents, ~/.pi/agent, then the project's .agents and .pi). */
export const DEFAULT_CONFIG = {
  /** Most notebooks followed at once in auto mode. */
  maxNotebooks: 8,
  /** Put the notebooks' state in the model's context at each prompt. */
  context: true,
  /** Append changes rather than repeating full notebook outlines. */
  contextMode: "changes" as ContextMode,
  /** Run Plotly figures live (hover, zoom) in the view and the transcript; false draws pictures. */
  liveCharts: true,
  view: {
    ...structuredClone(DEFAULT_VIEW_PREFERENCES),
    /** Open the notebook view with the whole section in the detail pane (O toggles it). */
    outputs: false,
    /** Cells' code in the detail: "open", or "folded" to its first line (Enter flips a cell). */
    code: "open",
    /** Open the notebook view docked beside the chat instead of full screen (Pi's fullscreen mode). */
    split: false,
    /** Dock a notebook beside the chat when the agent starts running its cells. */
    autoSplit: true,
    /** The run chain view (@): "file" or "run" order; "wave" turns it on when a run starts while following. */
    chain: { order: "file", follow: "manual" },
    /** When the view resumes following the running cell after you move away: "agent" (its turns and runs), "always" (any run) or "manual" (only f). */
    follow: "agent",
    /** Follow explicit agent notebook targets in the dock, everywhere, or only manually. */
    followNotebooks: "docked",
    /** Nerd Font icons and symbols some fonts lack; false uses plain labels and common glyphs. */
    icons: true,
  },
  execution: { command: [] as string[] },
  completion: { mode: "subscribed" },
  /** Attach to host-capable notebooks (marimo main) as a pair agent, and turn their agent messages into prompts. */
  pair: { inbox: true },
  server: {
    /** How Pi starts marimo; [] picks the notebook's project marimo (nearest uv.lock, else .venv), else `marimo` on the PATH. */
    command: [] as string[],
  },
};
export type Config = typeof DEFAULT_CONFIG;

/** The `/marimo` subcommands, with what each does, for completion and the unknown-subcommand warning. */
const SUBCOMMANDS: Array<[string, string]> = [
  ["view", "open the busiest notebook, or the one named (full screen, or docked with view.split)"],
  ["split", "dock the busiest notebook, or the one named, beside the chat (again: close it)"],
  ["edit", "start a notebook here and open it, no browser needed"],
  ["new", "create a notebook, start it and open it"],
  ["stop", "stop a notebook server Pi started"],
  ["open", "open a waiting notebook in the browser"],
  ["auto", "follow every notebook open under this directory"],
  ["off", "follow nothing"],
  ["show", "print the state block the model sees"],
  ["diagnose", "show read-only notebook connection diagnostics"],
  ["watch", "subscribe to the notebook's currently observed execution wave"],
  ["unwatch", "unsubscribe from an execution without interrupting Python"],
  ["executions", "list this session and branch's execution records"],
  ["attach", "reattach Pi to notebook messages after it was detached in marimo"],
  ["lens", "print the open Lens selections"],
  ["chart", "show a cell's chart in the transcript"],
  ["inspect", "drive the newest transcript chart from the keyboard"],
];

/** A chart spec drawn to a PNG by one of the renderers, waiting at most `ms`; undefined when it fails or takes longer. */
export function renderPng(renderer: Pick<ChartRenderer, "request" | "peek">, spec: string, ms = 10_000): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
    const finish = (png: string | undefined) => { clearTimeout(timer); resolve(png); };
    const state = renderer.request(spec, () => { const s = renderer.peek(spec); finish(s?.status === "ready" ? s.png : undefined); });
    if (state.status === "ready") finish(state.png);
    else if (state.status === "failed") finish(undefined);
  });
}

type Entry = { type?: string; customType?: string; data?: unknown };

/** The latest list a session entry saved under `key` (`engaged`, `included`), and the cwd it was saved in. */
function savedList(entries: readonly Entry[], key: "engaged" | "included"): { paths: string[]; cwd?: string } {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "custom" || entry.customType !== ENTRY) continue;
    const data = entry.data as Record<string, unknown> | undefined;
    const list = data?.[key];
    if (Array.isArray(list)) return { paths: list.filter((p): p is string => typeof p === "string"), ...(typeof data?.cwd === "string" ? { cwd: data.cwd } : {}) };
  }
  return { paths: [] };
}

/**
 * The notebooks a session restores under `key`: `engaged` (worked in) or `included` (opened itself,
 * followed wherever they are). A list saved in another checkout, as a session forked into a worktree
 * carries its parent's entries, keeps only the notebooks under this cwd (`realCwd`, canonical like
 * the saved paths): the parent's others are not this session's, and would take its follow slots and
 * share names with this checkout's own copies. A list saved without its cwd (before entries named
 * it) counts as another checkout's when the session was forked from one (`parentCwd`). `dropped`
 * says whether any were left out, so the scoped list can be saved.
 */
export function restoredList(entries: readonly Entry[], key: "engaged" | "included", cwd: string, realCwd: string, parentCwd?: string): { paths: string[]; dropped: boolean } {
  const saved = savedList(entries, key);
  const foreign = saved.cwd !== undefined ? saved.cwd !== cwd : parentCwd !== undefined && parentCwd !== cwd;
  if (!foreign) return { paths: saved.paths, dropped: false };
  const paths = saved.paths.filter((p) => within(p, realCwd) || within(p, cwd));
  return { paths, dropped: paths.length !== saved.paths.length };
}

/** The cwd of the session this one was forked from, "" when it cannot be read, undefined when none. */
export function parentCwdOf(header: { parentSession?: string } | null | undefined): string | undefined {
  if (!header?.parentSession) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(header.parentSession, "r");
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const first = buf.subarray(0, n).toString("utf8").split("\n")[0]!;
    const cwd = (JSON.parse(first) as { cwd?: unknown }).cwd;
    return typeof cwd === "string" ? cwd : "";
  } catch {
    return "";
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
  }
}

function savedMode(entries: readonly Entry[]): Mode | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "custom" || entry.customType !== ENTRY) continue;
    const mode = parseMode((entry.data as { mode?: unknown } | undefined)?.mode);
    if (mode) return mode;
  }
  return undefined;
}

/**
 * The text of the last pi-marimo state block the model still sees on this branch, or undefined.
 * Walks back from the leaf; past a compaction entry only blocks at or after its firstKeptEntryId count.
 */
export function lastStateText(branch: ReadonlyArray<{ id?: string; type?: string; customType?: string; content?: unknown; firstKeptEntryId?: string }>): string | undefined {
  let keptFrom: number | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type === "compaction" && keptFrom === undefined) {
      keptFrom = branch.findIndex((e) => e.id === entry.firstKeptEntryId);
      if (keptFrom < 0) return undefined;
    } else if (entry.type === "custom_message" && entry.customType === MESSAGE_TYPE) {
      if (keptFrom !== undefined && i < keptFrom) return undefined;
      return typeof entry.content === "string" ? entry.content : undefined;
    }
  }
  return undefined;
}

/** Native subscriptions leave the conversation free; no companion extension is required. */
export function withExecutionHint(text: string, runningPaths: string[]): string {
  if (!runningPaths.length) return text;
  const hint = `To resume when notebook work finishes, use marimo_watch with its notebook path: ${runningPaths.join(", ")}. Read results with marimo_execution; do not poll a busy kernel with Python.`;
  const close = `</${STATE_TAG}>`;
  return text.endsWith(close) ? `${text.slice(0, -close.length).replace(/\n?$/u, "\n")}${hint}\n${close}` : `${text}\n${hint}`;
}

/** A user's prompt ends the window of "the agent's changes since your last message"; a background run's completion resuming the agent does not. */
export function clearsAgentChanges(event: { messageType?: string; message?: { customType?: string } } | undefined): boolean {
  return !(event?.messageType === "custom" && event.message?.customType === COMPLETION_MESSAGE);
}

/** Execute with the explicit CLI prefix, the server's original project, then normal server-command defaults. */
export function executionCommand(config: Pick<Config, "execution" | "server">, cwd: string, server?: { command?: string[]; cwd?: string }, notebookDir = cwd): { command: string[]; cwd: string } {
  if (config.execution.command.length) return { command: [...config.execution.command], cwd };
  if (server?.command?.length) return { command: [...server.command], cwd: server.cwd ?? cwd };
  return { command: serverCommand(config.server.command, notebookDir, undefined, cwd), cwd };
}

export default function piMarimo(pi: ExtensionAPI): void {
  let watcher: MarimoWatcher | undefined;
  let ctxRef: ExtensionContext | undefined;
  /** Save the notebooks this session opened or worked in, with the checkout they belong to (see restoredList). */
  const saveList = (key: "engaged" | "included"): void => {
    if (watcher) pi.appendEntry(ENTRY, { [key]: key === "engaged" ? watcher.engaged() : watcher.included(), ...(ctxRef ? { cwd: ctxRef.cwd } : {}) });
  };
  /** Pi's TUI, captured through an empty widget, so transcript charts can ask for a redraw. */
  let tuiRef: { requestRender(): void } | undefined;
  const chartComponents = new Map<string, ChatChart>();
  const vega = new VegaRenderer();
  let inspectOff: (() => void) | undefined;
  let config: Config = DEFAULT_CONFIG;
  const preferences = new SessionPreferences();
  // Runtime-owned services: constructors do not load grammars or start browser processes.
  const syntax = new SyntaxHighlighter(message => ctxRef?.ui.notify(`marimo: ${message}`, "warning"));
  const diagrams = new MermaidRenderer();

  /** The followed notebook's cell a chart tool names, by id or name. */
  const findChartCell = (cellRef: string, notebook?: string): { f: Followed; cell: Cell } => {
    const followed = watcher?.followed() ?? [];
    const pool: Followed[] = notebook ? followed.filter((f) => f.attachment.path.endsWith(notebook) || f.canonicalPath?.endsWith(notebook)) : followed;
    const ref = cellRef.trim();
    for (const f of pool) {
      const cell = f.notebook.ordered().find((c) => c.id === ref || c.name === ref);
      if (cell) return { f, cell };
    }
    const names = pool.flatMap((f) => f.notebook.ordered().filter((c) => c.output?.plotly || c.output?.image || c.output?.vega).map((c) => (c.name !== "_" ? c.name : c.id)));
    throw new Error(`No cell "${ref}" in ${pool.length ? pool.map((f) => basename(f.attachment.path)).join(", ") : "the followed notebooks"}.${names.length ? ` Cells with charts: ${names.join(", ")}.` : ""}`);
  };

  /** Up to `max` pictures of a cell's charts, in document order, for the model to look at; `total` counts every chart leaf. */
  const chartPictures = async (out: CellOutput | undefined, max = 4): Promise<{ pngs: string[]; total: number }> => {
    const leaves = outputLeaves(out);
    const charts = leaves.filter((l) => l.image || l.plotly || l.vega);
    const pngs: string[] = [];
    for (const leaf of charts) {
      if (pngs.length >= max) break;
      const png = leaf.image ? leaf.image.data : leaf.plotly ? await renderPng(sharedPlotly(), leaf.plotly, 120_000) : leaf.vega ? await renderPng(vega, leaf.vega, 120_000) : undefined;
      if (png) pngs.push(png);
    }
    return { pngs, total: charts.length };
  };

  /** A notebook cell's chart as a transcript entry: a Plotly figure to run live, else a picture. */
  const chartEntry = async (cellRef: string, notebook?: string): Promise<ChartEntry> => {
    const { f, cell } = findChartCell(cellRef, notebook);
    const base = { path: f.attachment.path, cell: cell.id, label: cell.name !== "_" ? cell.name : cell.id };
    const out = cell.output;
    if (out?.plotly && config.liveCharts !== false) return { ...base, plotly: out.plotly };
    if (out?.image) return { ...base, png: out.image.data };
    if (out?.plotly) {
      const png = await renderPng(sharedPlotly(), out.plotly, 120_000);
      if (png) return { ...base, png };
      return { ...base, note: "[chart: could not draw the Plotly figure]" };
    }
    if (out?.vega) {
      const png = await renderPng(vega, out.vega, 120_000);
      if (png) return { ...base, png };
      return { ...base, note: "[chart: could not draw the Vega-Lite spec]" };
    }
    return { ...base, note: out ? `[no chart: the cell's output is ${out.text}]` : "[no output: run the cell first]" };
  };

  /** Starts the keyboard pointer on the newest transcript chart; keys go to it until Esc. */
  const inspectLatest = (ui: ExtensionContext["ui"]): boolean => {
    const chart = latestChart();
    if (!chart?.inspect()) return false;
    inspectOff?.();
    inspectOff = ui.onTerminalInput((data) => {
      if (!chart.live.inspecting) { inspectOff?.(); inspectOff = undefined; return undefined; }
      chart.live.key(data);
      tuiRef?.requestRender();
      if (!chart.live.inspecting) { inspectOff?.(); inspectOff = undefined; ui.setStatus("marimo-inspect", undefined); }
      return { consume: true };
    });
    ui.setStatus("marimo-inspect", "chart: arrows or hjkl move · space drag · +/- zoom · 0 reset · esc done");
    tuiRef?.requestRender();
    return true;
  };
  // Per notebook path: browser edits after this change number are flagged as new.
  const seen = new Map<string, number>();
  let pending: ReturnType<typeof setTimeout> | undefined;
  /** Followed notebooks that were running or queued at the last render, to spot a run that starts. */
  let wasBusy = new Set<string>();
  let ticker: ReturnType<typeof setInterval> | undefined;
  let lastStatus: string[] = [];
  /** Notes for top-level tool calls whose marimo-pair calls were ambiguous, by call id. */
  const ambiguous = new Map<string, string>();
  /** Prompts sent so far, and the prompt in which this session's agent last worked in each notebook (by path). */
  let prompts = 0;
  const touchedAt = new Map<string, number>();
  let agentTarget: { seq: number; key: string } | undefined;
  let targetSeq = 0;
  const targetListeners = new Set<() => void>();
  const viewStates = new Map<string, ViewState>();
  const publishAgentTarget = (f: Followed): void => {
    if (f.connection !== "connected" || !f.notebook.ready) return;
    agentTarget = { seq: ++targetSeq, key: notebookKey(f) };
    for (const listener of [...targetListeners]) {
      try { listener(); } catch { /* A view must not fail an accepted dispatch. */ }
    }
    tuiRef?.requestRender();
    schedule();
  };
  let lastLensStatus: string | undefined;
  // Lens selections (path + selection id) already seen, so only new ones are offered as a next prompt.
  const lensSeen = new Set<string>();
  let offering = false;
  let busy = false;
  // A cell the agent started that outlives its turn, shown in herdr (interactive sessions only).
  const hold = new KernelHold();
  let herdr: HerdrHold | undefined;
  pi.events?.on("herdr:ready", () => herdr?.resend());
  const bg = new BgBridge(pi.events, (command) => watcher?.targeted(pairTargets(command)) ?? [], () => ctxRef?.mode === "tui");
  // A stopped job that drove a run: its client is gone but the cells still run, so stop them too.
  pi.events?.on("bg:killed", (data) => {
    const paths = bg.killed((data as { id?: unknown } | undefined)?.id);
    for (const f of watcher?.followed() ?? []) {
      if (paths.includes(f.attachment.path) && f.connection === "connected" && kernelBusy(f)) void interruptKernel(f.attachment).catch(() => undefined);
    }
  });
  pi.events?.on("bg:tasks", (data) => {
    bg.onTasks((data as { tasks?: unknown } | undefined)?.tasks);
    if (hold.active) bg.noteCovered(hold.paths);
    if (watcher && ctxRef) bg.annotate(watcher.followed(), ctxRef.cwd);
  });

  // The notebooks as background work (ui/source.ts): rows in pi-bg's /tasks view, a pill under the
  // prompt while one is busy, and a full-screen view of each (ui/view.ts).
  // Widget changes from the view, a held key coalesced into one call.
  const widgetSender = new WidgetSender(
    (target, id, value) => {
      const f = watcher?.followed().find((o) => o.attachment.url === target.url && o.attachment.sessionId === target.sessionId) ?? watcher?.followed().find((o) => o.attachment.url === target.url);
      return setUiValues(f?.attachment ?? target, [id], [value], process.env.MARIMO_TOKEN);
    },
    120,
    (e) => ctxRef?.ui.notify(`marimo: could not set the widget: ${e instanceof Error ? e.message : String(e)}`, "warning"),
  );
  /** A cell's picture for a Lens mark: its PNG, else its chart drawn to one (at most 10 s). */
  const chartPng = async (cell: Cell): Promise<string | undefined> => {
    const out = cell.output;
    if (out?.image) return out.image.data;
    if (out?.vega) return renderPng(vega, out.vega);
    if (out?.plotly) return renderPng(sharedPlotly(), out.plotly);
    return undefined;
  };
  const tokenOpt = process.env.MARIMO_TOKEN ? { token: process.env.MARIMO_TOKEN } : {};
  const engageExecution = (f: Followed) => {
    if (!watcher) return;
    const before = watcher.engaged().length;
    watcher.touch([{ url: f.attachment.url, file: f.attachment.path, session: f.attachment.sessionId }]);
    if (watcher.engaged().length !== before) saveList("engaged");
    touchedAt.set(f.attachment.path, prompts);
    publishAgentTarget(f);
  };
  const executions = new ExecutionSession(pi, {
    followed: () => watcher?.followed() ?? [],
    command: (f, settings, cwd) => executionCommand({ execution: settings.execution, server: config.server }, cwd, ownServers().find(f.attachment.url), dirname(f.canonicalPath ?? f.attachment.path)),
    // The official CLI uses the already selected session; do not create/retry a mutation on another kernel.
    acquireTarget: async (f) => ({ url: f.attachment.url, sessionId: f.attachment.sessionId, notebookId: f.attachment.notebookId, runtimeId: f.attachment.runtimeId }),
    engage: engageExecution,
    onChange: () => schedule(),
    agentBusy: () => ctxRef?.isIdle() === false,
  });
  // Pi as an agent of the notebooks this session uses (core/pair-inbox.ts): marimo shows it attached, and what
  // the notebook sends its agent arrives as a prompt, a follow-up while the agent is busy.
  const pairInbox = new PairInbox({
    onMessage: (m) => {
      if (watcher) {
        const before = watcher.engaged().length;
        watcher.touch([{ url: m.serverUrl, file: m.path }]);
        if (watcher.engaged().length !== before) saveList("engaged");
      }
      const idle = ctxRef?.isIdle() !== false;
      pi.sendUserMessage(`Agent message from marimo (notebook ${relativePath(m.path, ctxRef?.cwd ?? "")}).\n${m.text}`, idle ? undefined : { deliverAs: "followUp" });
    },
    onTrouble: (t, error) => ctxRef?.ui.notify(`marimo: could not attach Pi to ${basename(t.path)} for notebook messages (${error.message}); retrying`, "warning"),
    onDetached: (t) => ctxRef?.ui.notify(`marimo: detached from ${basename(t.path)} in marimo; /marimo attach reattaches`, "info"),
  });
  const cellOperations = new CellOperations({
    select: selector => executions.resolveNotebook(selector),
    followed: () => watcher?.followed() ?? [],
    engage: engageExecution,
  });
  registerExecutionMessageRenderers(pi, COMPLETION_MESSAGE, EXECUTIONS_MESSAGE);
  registerExecutionTools(pi, executions, (id, params, signal) => cellOperations.guardNativeCall(id, params, signal));
  registerCellOperations(pi, cellOperations);
  const executionActivity = (f: Followed) => {
    const activity = executions.activity(f);
    return { ...activity, detail: activity.detail.filter(part => part !== "executing Python" || !kernelBusy(f)) };
  };
  // Inline mutations use the followed session directly, without opening a competing editor.
  // Drafts and services remain bound to that notebook/session identity.
  const editors = new InlineEditorManager();
  const editServices = new Map<NotebookState, { service: EditCellService; isCurrent: () => boolean; target: EditorSession }>();
  const packageClients = new Map<NotebookState, { client: PackageClient; target: EditorSession; isCurrent: () => boolean }>();
  const reconciliations = new Set<AbortController>();
  const disposeEditServices = (): void => {
    for (const { service } of editServices.values()) service.dispose();
    editServices.clear();
    for (const { client } of packageClients.values()) client.dispose();
    packageClients.clear();
    for (const controller of reconciliations) controller.abort();
    reconciliations.clear();
  };
  const pruneEditServices = (): void => {
    for (const [notebook, entry] of packageClients) {
      if (!entry.isCurrent()) { entry.client.dispose(); packageClients.delete(notebook); }
    }
    for (const [notebook, entry] of editServices) {
      if (!entry.isCurrent()) { entry.service.dispose(); editServices.delete(notebook); }
    }
  };
  const resolveEditorTarget = async (f: Followed): Promise<EditorSession> => {
    if (f.connection !== "connected") throw new Error("Notebook session changed; your draft is kept");
    const { url, path, sessionId } = f.attachment;
    const notebook = f.notebook;
    const current = () => watcher?.followed().some(o => o.notebook === notebook && o.connection === "connected" && o.notebook.ready && o.attachment.url === url && o.attachment.path === path && o.attachment.sessionId === sessionId);
    if (!current()) throw new Error("Notebook session changed; your draft is kept");
    return { url, sessionId, notebookId: f.attachment.notebookId };
  };
  const editorService = async (f: Followed): Promise<EditCellService> => {
    const notebook = f.notebook;
    const { url, path, sessionId } = f.attachment;
    // A kernel replay replaces Cell objects even when notebook/session IDs survive.
    const anchors = [...notebook.cells.values()];
    const owner = watcher;
    const target = await resolveEditorTarget(f);
    const isCurrent = () => watcher === owner && (anchors.length === 0 || anchors.some(cell => notebook.cells.get(cell.id) === cell)) &&
      (watcher?.followed().some(o => o.notebook === notebook && o.connection === "connected" && notebook.ready && o.attachment.url === url && o.attachment.path === path && o.attachment.sessionId === sessionId) ?? false);
    if (!isCurrent()) throw new Error("Notebook session changed; your draft is kept");
    pruneEditServices();
    const previous = editServices.get(notebook);
    if (previous?.target.sessionId === target.sessionId) return previous.service;
    previous?.service.dispose();
    const service = new EditCellService({
      target, notebook, isCurrent, execute: runScratch,
      onRunError: error => ctxRef?.ui.notify(`marimo: ${error.message}`, "warning"),
      reconcile: async () => {
        if (!isCurrent()) return;
        const seq = notebook.seq;
        const ids = [...notebook.cells.keys()];
        const marker = `pi-marimo-reconcile-${randomUUID()}:`;
        let codes: unknown;
        const controller = new AbortController();
        reconciliations.add(controller);
        try {
          // Read source only; no edit/run calls and no mutation replay on uncertainty.
          const result = await runScratch(target, `import json\nimport marimo._code_mode as cm\n_codes = {}\nasync with cm.get_context() as ctx:\n    for _id in ${pythonJson(ids)}:\n        try:\n            _codes[_id] = ctx.cells[_id].code\n        except KeyError:\n            _codes[_id] = None\nprint(${pythonJson(marker)} + json.dumps(_codes))\n`, event => {
            if (event.stream === "stdout" && event.text.startsWith(marker)) codes = JSON.parse(event.text.slice(marker.length));
          }, controller.signal);
          // Never replace a newer SSE document with an older read snapshot.
          if (!result.success || !isCurrent() || notebook.seq !== seq || !codes || typeof codes !== "object") return;
          const source = codes as Record<string, unknown>;
          const changes = ids.flatMap(cellId => typeof source[cellId] === "string"
            ? [{ type: "set-code", cellId, code: source[cellId] }]
            : source[cellId] === null ? [{ type: "delete-cell", cellId }] : []);
          notebook.apply("notebook-document-transaction", { transaction: { source: "kernel", changes } });
          schedule();
        } finally { reconciliations.delete(controller); }
      },
    });
    editServices.set(notebook, { service, isCurrent, target });
    return service;
  };
  const packageClient = async (f: Followed): Promise<PackageClient> => {
    const notebook = f.notebook;
    const { url, path, sessionId } = f.attachment;
    const anchors = [...notebook.cells.values()];
    const owner = watcher;
    const target = await resolveEditorTarget(f);
    const isCurrent = () => watcher === owner && (anchors.length === 0 || anchors.some(cell => notebook.cells.get(cell.id) === cell)) &&
      (watcher?.followed().some(o => o.notebook === notebook && o.connection === "connected" && notebook.ready && o.attachment.url === url && o.attachment.path === path && o.attachment.sessionId === sessionId) ?? false);
    if (!isCurrent()) throw new Error("Notebook session changed; refresh packages");
    pruneEditServices();
    const previous = packageClients.get(notebook);
    if (previous?.target.sessionId === target.sessionId) return previous.client;
    previous?.client.dispose();
    const client = new PackageClient({ target, filename: path, notebook, isCurrent,
      isConnected: () => f.connection === "connected", executeOnce: runScratch,
      reconcile: () => { schedule(); },
    });
    packageClients.set(notebook, { client, target, isCurrent });
    return client;
  };
  const viewActions: ViewActions = {
    packages: packageClient,
    editors,
    saveCell: async (f: Followed, cellId: string, code: string, expectedCode: string): Promise<SaveReceipt> => (await editorService(f)).saveCell(cellId, code, expectedCode),
    deleteCell: async (f: Followed, cellId: string, expectedCode: string): Promise<void> => (await editorService(f)).deleteCell(cellId, expectedCode),
    runSavedCell: async (f: Followed, cellId: string, canonicalCode: string): Promise<void> => (await editorService(f)).runSavedCell(cellId, canonicalCode),
    confirm: async (question: string, choices: readonly string[]): Promise<string | undefined> => {
      if (!ctxRef || choices.length === 0) return undefined;
      // Native select starts on the first (cancel) choice. Numbering keeps even
      // truncated labels unique, while callers receive their original choice.
      const labels = choices.map((choice, i) => truncateToWidth(`${i + 1}. ${choice}`, 42));
      const selected = await ctxRef.ui.select(question, labels);
      return selected === undefined ? undefined : choices[labels.indexOf(selected)];
    },
    copy: (text: string): void => {
      const terminal = (tuiRef as unknown as { terminal?: { write?(data: string): void } } | undefined)?.terminal;
      if (!terminal?.write) throw new Error("Copying needs a terminal.");
      terminal.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
    },
    followed: () => watcher?.followed() ?? [],
    interrupt: (f) => interruptKernel(f.attachment),
    executionActivity,
    openInBrowser: (f) => openUrl(notebookUrl(f.attachment)),
    run: (f, cells) => runCells(f.attachment, cells),
    servers: (f) => [...bg.servers(f.attachment.path), ...(ownServers().find(f.attachment.url) ? ["started by Pi"] : [])],
    stopServers: (f) => bg.stopServers(f.attachment.path) + (ownServers().stop(f.attachment.url) ? 1 : 0),
    lastRun: (f) => source.lastRun(f),
    agentBusy: () => ctxRef?.isIdle() === false,
    ask: (f, cell, text) => {
      // Asking about a notebook is working in it: it becomes this session's, and current.
      if (watcher) {
        const before = watcher.engaged().length;
        watcher.touch([{ url: f.attachment.url, file: f.attachment.path }]);
        if (watcher.engaged().length !== before) saveList("engaged");
      }
      const idle = ctxRef?.isIdle() !== false;
      pi.sendUserMessage(askMessage(text, f, cell, ctxRef?.cwd ?? ""), idle ? undefined : { deliverAs: "followUp" });
    },
    scratch: (f, code, onEvent, signal) => runScratch(f.attachment, code, onEvent, signal),
    setWidget: (f, cell, w, value) => {
      f.notebook.setUserValue(cell.id, w.objectId, w.label, value);
      widgetSender.set(f.attachment, w.objectId, value);
      schedule();
    },
    mark: async (f, cell, note) => {
      const png = await chartPng(cell);
      return markCell(f, cell, note, { ...(process.env.MARIMO_TOKEN ? { token: process.env.MARIMO_TOKEN } : {}), ...(png ? { png } : {}) });
    },
    unmark: (f, id) => unmarkSelection(f, id, process.env.MARIMO_TOKEN ? { token: process.env.MARIMO_TOKEN } : {}),
    table: {
      call: (f, id, fn, args) => callFunction({ attachment: f.attachment, notebook: f.notebook }, id, fn, args, tokenOpt),
      file: (f, ref) => fileText(f, ref, tokenOpt),
    },
    setTableSelection: (f, cell, objectId, value) => {
      f.notebook.setUserValue(cell.id, objectId, cell.output?.table?.label || "table selection", value);
      widgetSender.set(f.attachment, objectId, value);
      schedule();
    },
    saveTable: async (f, cell, objectId) => {
      const { text } = await downloadCsv(f, objectId, tokenOpt);
      const base = cellTitle(f.notebook, cell).replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "table";
      const dir = ctxRef?.cwd ?? process.cwd();
      let name = `${base}.csv`;
      for (let n = 2; existsSync(resolve(dir, name)); n++) name = `${base}-${n}.csv`;
      writeFileSync(resolve(dir, name), text);
      return name;
    },
  };
  let fullOpen = false;
  /** The view's actions, read fresh each time a view opens (settings, and the suite's editor from pi-vim). */
  const viewOptions = (keys: unknown): ViewActions => {
    const suite = pi.events ? requestEditorFactory(pi.events) : undefined;
    return {
      ...viewActions,
      preferences,
      syntax,
      diagrams,
      liveCharts: config.liveCharts,
      outputs: config.view.outputs,
      code: config.view.code === "folded" ? "folded" : "open",
      chainOrder: config.view.chain.order === "run" ? "run" : "file",
      chainFollow: config.view.chain.follow === "wave" ? "wave" : "manual",
      autoFollow: config.view.follow === "always" || config.view.follow === "manual" ? config.view.follow : "agent",
      followNotebooks: config.view.followNotebooks === "always" || config.view.followNotebooks === "manual" ? config.view.followNotebooks : "docked",
      agentTarget: () => agentTarget,
      onAgentTarget: (listener) => { targetListeners.add(listener); return () => { targetListeners.delete(listener); }; },
      notebookStates: viewStates,
      keybindings: keys,
      ...(suite ? { editorFactory: suite.factory } : {}),
      // Docking waits for the overlay to close, or Pi's focus restore takes focus back from the docked view.
      dock: (key, state) => { setTimeout(() => { if (ctxRef && !split.open(ctxRef, key, { focus: true, state })) void openFull(key, ctxRef.ui, state); }, 0); },
      undock: (key, state) => { split.close(true); if (ctxRef) void openFull(key, ctxRef.ui, state); },
    };
  };
  const openFull = (key: string, ui: unknown, state?: ViewState): Promise<void> => {
    fullOpen = true;
    return (ui as ExtensionContext["ui"]).custom<void>((tui, theme, keys, done) =>
      new NotebookView(tui, theme, key, { ...viewOptions(keys), ...(state ? { initial: state } : {}) }, () => done(undefined)), FULL_SCREEN)
      .finally(() => { fullOpen = false; });
  };
  const split = new NotebookSplit(pi, (tui, theme, key, host, close, state) =>
    new NotebookView(tui, theme, key, { ...viewOptions(getKeybindings()), docked: host, ...(state ? { initial: state } : {}) }, close), {
    // ctrl+' docks the notebook this session uses now (else Sidebar's ctrl+' does its own thing).
    active: () => {
      const f = mine().find((o) => o.connection === "connected" && o.notebook.ready);
      return f ? notebookKey(f) : undefined;
    },
    busy: () => fullOpen,
  });
  const openView = async (key: string, ui: unknown): Promise<void> => {
    const target = viewActions.followed().find(f => notebookKey(f) === key);
    if (editors.active && target && !editors.owns(target) && !await editors.close()) return;
    if (config.view.split && ctxRef && split.open(ctxRef, key, { focus: true, quiet: true })) return;
    await openFull(key, ui);
  };
  const source: NotebookSource = new NotebookSource({
    followed: viewActions.followed,
    open: openView,
    interrupt: viewActions.interrupt,
    changed: () => {
      pi.events?.emit(ACTIVITY_CHANGED, { id: source.section.id });
      ownPill.update();
    },
    hostedChanged: () => bindPill(),
    executionActivity,
    drivers: (f) => bg.drivers(f.attachment.path),
    servers: (f) => bg.servers(f.attachment.path),
    engaged: () => mine(),
    unopened: () => unopened(),
    openUrl,
    openUnopened: async (u) => {
      if (!u.server || !u.file || !u.notebookId) return;
      await attachWaiting({ url: u.server, path: u.file, notebookId: u.notebookId });
      const f = watcher?.followed().find((o) => o.attachment.path === u.file || o.canonicalPath === u.file);
      if (f) await openView(notebookKey(f), ctxRef?.ui);
    },
  });
  const ownPill = new PillView({
    pill: (now) => source.pill(now),
    open: () => (ctxRef ? source.section.openDialog?.(ctxRef.ui)?.catch(() => undefined) : undefined),
    openRow: (key) => (ctxRef ? source.section.open(key, ctxRef.ui).catch(() => undefined) : undefined),
    canStopRow: (row) => stoppable(source.section, row),
    stopRow: (key) => source.section.stop?.(key),
  }, "pi-marimo-pill");
  /** pi-marimo draws its own pill only in the TUI, and only while no host (pi-subagents, pi-bg) shows it. */
  const bindPill = () => {
    ownPill.setUI(ctxRef?.mode === "tui" && !source.hosted ? (ctxRef.ui as never) : undefined);
    ownPill.update();
  };
  const offer = () => {
    if (ctxRef?.mode === "tui") pi.events?.emit(ACTIVITY_SECTION, { section: source.section });
  };
  pi.events?.on(ACTIVITY_HOST, () => offer());
  pi.events?.on(ACTIVITY_GONE, (data) => {
    const id = (data as { id?: string } | undefined)?.id;
    if (id && id !== source.section.id) source.section.setHosted?.(false, id);
  });

  /** The followed notebooks this session uses, the current one first. */
  const mine = () => (watcher?.followed() ?? []).filter((f) => f.engaged);

  /** Starts a waiting notebook's kernel without a browser and waits for it to be followed. */
  const attachWaiting = async (w: Pick<Waiting, "url" | "path" | "notebookId">): Promise<void> => {
    const owner = watcher;
    if (!owner) throw new Error("Notebook watcher is unavailable");
    await startRuntime({ url: w.url, notebookId: w.notebookId });
    if (watcher !== owner || !await owner.waitForReady({ url: w.url, path: w.path }, 15_000) || watcher !== owner) {
      throw new Error(`Could not follow ${w.path} at ${w.url} after starting its kernel; no action was sent`);
    }
  };
  /**
   * Follows a notebook file wherever it is, without the view or a browser: a session already holding
   * it is followed; a server waiting for it gets its kernel started; else Pi starts a server with the
   * notebook's project marimo (servers.ts). Resolves to the followed notebook, or to none when its
   * server runs but Pi cannot follow it yet; throws when it cannot get that far.
   */
  const openNotebook = async (abs: string, cwd: string, notify: (text: string) => void): Promise<{ followed?: Followed; url?: string }> => {
    if (!watcher) throw new Error("Notebook watcher is unavailable");
    if (watcher.mode.kind === "off") throw new Error("following is off; /marimo auto turns it back on");
    const real = await realpath(abs).catch(() => abs);
    watcher.include([real]);
    watcher.engage([real]);
    saveList("included");
    saveList("engaged");
    const find = () => watcher?.followed().find((f) => f.canonicalPath === real || f.attachment.path === abs);
    // Rescan until the watcher follows it (including the path again makes the next scan one to wait for).
    const follow = async (tries: number) => {
      for (let i = 0; i < tries && watcher && !find(); i++) {
        watcher.include([real]);
        await watcher.settle(3000);
        if (!find()) await new Promise((r) => setTimeout(r, 300));
      }
      return find();
    };
    let f = await follow(1);
    let url = f?.attachment.url;
    if (!f) {
      const waiting = watcher.waiting().find((w) => w.canonicalPath === real || w.path === abs);
      if (waiting) {
        url = waiting.url;
        await attachWaiting(waiting);
      } else {
        let server = ownServers().byFile(abs);
        if (!server) {
          const command = serverCommand(config.server.command, dirname(abs), undefined, cwd);
          await checkMarimoVersion(command, cwd);
          notify(`marimo: starting ${basename(abs)} (${command.join(" ")})…`);
          server = await ownServers().start({ command, file: abs, cwd });
        }
        url = server.url;
        // marimo announces the new server's notebook when the catalog reconnects.
        let started: Waiting | undefined;
        for (const end = Date.now() + 15_000; !started && Date.now() < end && watcher;) {
          watcher.refresh();
          await watcher.settle(3000);
          started = watcher.waiting().find((w) => w.canonicalPath === real || w.path === abs);
          if (!started) await new Promise((r) => setTimeout(r, 300));
        }
        if (!started) throw new Error(`marimo started ${basename(abs)} at ${server.url}, but its notebook did not appear`);
        await attachWaiting(started);
      }
      f = await follow(10);
    }
    return { ...(f ? { followed: f } : {}), ...(url ? { url } : {}) };
  };
  /** `/marimo edit` and `/marimo new`: follow the file wherever it is (openNotebook), and open it in the view. */
  const openFile = async (abs: string, ctx: ExtensionContext): Promise<void> => {
    if (!watcher) return;
    let f: Followed | undefined;
    let url: string | undefined;
    try {
      ({ followed: f, url } = await openNotebook(abs, ctx.cwd, (text) => ctx.ui.notify(text, "info")));
    } catch (e) {
      ctx.ui.notify(`marimo: ${e instanceof Error ? e.message : String(e)}`, "warning");
      return;
    }
    if (!f) {
      ctx.ui.notify(`marimo: ${basename(abs)} is running${url ? ` at ${url}` : ""}, but Pi could not follow it yet; /marimo view opens it once it appears`, "warning");
      return;
    }
    if (ctx.mode === "tui") await openView(notebookKey(f), ctx.ui);
    else ctx.ui.notify(`marimo: ${basename(abs)} is open at ${f.attachment.url}`, "info");
  };

  /** The waiting notebooks a marimo-pair call names (by server, by file, or both). */
  const waitingFor = (targets: ReturnType<typeof pairTargets>): Waiting[] => {
    const out = new Map<string, Waiting>();
    for (const t of targets) {
      if (t.unresolved || (!t.url && !t.file && !t.notebook)) continue;
      for (const w of watcher?.waiting() ?? []) {
        const file = t.file;
        const fileOk = !file || w.path === file || w.canonicalPath === file || w.path.endsWith(`/${file}`) || w.canonicalPath.endsWith(`/${file}`);
        const urlOk = !t.url || sameServer(t.url, w.url);
        const notebookOk = !t.notebook || t.notebook === w.notebookId;
        if (fileOk && urlOk && notebookOk) out.set(`${w.url}\0${w.path}`, w);
      }
    }
    return [...out.values()];
  };

  /** Notebooks with no session to follow: running servers open in no browser, and pinned files not open. */
  const unopened = (): Unopened[] => {
    if (!watcher) return [];
    const out: Unopened[] = [];
    const waiting = watcher.waiting();
    for (const w of waiting) out.push({ key: `waiting:${w.url}\0${w.canonicalPath}`, path: w.canonicalPath, where: shortWhere(w.url), state: "not open", url: waitingUrl(w), server: w.url, file: w.path, notebookId: w.notebookId });
    const { mode } = watcher;
    if (mode.kind === "pinned") {
      const open = new Set([...watcher.followed().flatMap((f) => [f.attachment.path, f.canonicalPath]), ...waiting.flatMap((w) => [w.path, w.canonicalPath, w.pinned ?? w.path])]);
      for (const p of mode.paths) if (!open.has(p)) out.push({ key: `pinned:${p}`, path: p, state: "not open" });
    }
    return out;
  };

  /**
   * One footer line per notebook this session uses, per pinned one that is not open, and per
   * running server whose notebook is open in no browser (watcher.waiting), in file order so the
   * lines hold still while the agent moves between notebooks.
   */
  const statusLines = (): string[] => {
    if (!watcher) return [];
    const now = Date.now();
    const lines = mine().map((f) => {
      const activity = executionActivity(f);
      const text = statusText(statusParts(f.notebook, f.attachment, f.connection, now));
      return { path: f.attachment.path, text: [activity.running && !kernelBusy(f) ? text.replace(" · idle", "") : text, ...activity.detail].join(" · ") };
    });
    const { mode } = watcher;
    const waiting = watcher.waiting();
    for (const w of waiting) lines.push({ path: w.canonicalPath, text: waitingStatus(w) });
    if (mode.kind === "pinned") {
      const open = new Set([...watcher.followed().flatMap((f) => [f.attachment.path, f.canonicalPath]), ...waiting.flatMap((w) => [w.path, w.canonicalPath, w.pinned ?? w.path])]);
      for (const p of mode.paths) if (!open.has(p)) lines.push({ path: p, text: statusText({ notebook: basename(p), connection: "not open", queued: 0, errors: 0 }) });
    }
    return lines.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((l) => l.text);
  };

  const render = (): void => {
    pending = undefined;
    if (hold.active && watcher) {
      const held = hold.paths;
      let change = hold.update(watcher.followed(), Date.now());
      // A pi-bg job that drove these runs wakes the agent about their end: no second notice.
      if (change.kind === "finished" && bg.coversAll(held)) change = { kind: "released" };
      void herdr?.apply(change);
    }
    if (watcher && ctxRef) {
      executions.update(watcher.followed());
      bg.external(watcher.followed(), ctxRef.cwd);
      bg.annotate(watcher.followed(), ctxRef.cwd);
      source.update(watcher.followed());
      pairInbox.sync(config.pair?.inbox === false ? [] : mine()
        .filter((f) => f.connection === "connected" && f.attachment.notebookId)
        .map((f) => ({ serverUrl: f.attachment.url, notebookId: f.attachment.notebookId!, path: f.canonicalPath ?? f.attachment.path })));
    }
    // A notebook this session uses starts running while the agent works: dock it beside the chat.
    if (ctxRef?.mode === "tui" && watcher) {
      const busyNow = new Set(mine().filter((f) => f.connection === "connected" && (f.notebook.running() || f.notebook.queued() > 0)).map(notebookKey));
      const started = [...busyNow].find((k) => !wasBusy.has(k));
      if (started && config.view.autoSplit !== false && !fullOpen && ctxRef.isIdle() === false) split.autoOpen(ctxRef, started);
      wasBusy = busyNow;
    }
    // In the TUI the notebooks are rows under the prompt (ui/source.ts); other modes keep the footer lines.
    const lines = ctxRef?.mode === "tui" ? [] : statusLines();
    for (let i = 0; i < Math.max(lines.length, lastStatus.length); i++) {
      if (lines[i] !== lastStatus[i]) ctxRef?.ui.setStatus(statusKey(i), lines[i]);
    }
    lastStatus = lines;
    lensUpdate();
    // Tick the elapsed time while a cell runs, and while a run waits out a disconnect.
    const running = (watcher?.followed() ?? []).some((f) => f.connection === "connected" && (f.notebook.running() || executionActivity(f).running)) || bg.needsTick();
    if (running && !ticker) ticker = setInterval(render, 1000);
    if (!running && ticker) { clearInterval(ticker); ticker = undefined; }
  };

  /** The Lens footer line, and a next-prompt offer when the user marks something new while Pi is idle. */
  const lensUpdate = (): void => {
    const connected = mine().filter((f) => f.connection === "connected");
    const lens = lensStatusText(connected);
    if (lens !== lastLensStatus) {
      lastLensStatus = lens;
      ctxRef?.ui.setStatus(LENS_STATUS_KEY, lens);
    }
    // Selections made during a turn wait for it to end; the turn may have addressed them.
    const fresh: Array<{ path: string; label: string; key: string }> = [];
    let open = 0;
    for (const f of connected) {
      for (const s of f.notebook.lens.selections()) {
        open++;
        const key = `${f.attachment.path}\0${s.id}`;
        if (!lensSeen.has(key)) fresh.push({ path: f.attachment.path, label: s.label, key });
      }
    }
    if (!open && offering) {
      offering = false;
      pi.events?.emit("prompt:offer", { source: OFFER_SOURCE });
    }
    if (!fresh.length || busy || ctxRef?.mode !== "tui") return;
    for (const f of fresh) lensSeen.add(f.key);
    const files = [...new Set(fresh.map((f) => basename(f.path)))];
    const first = fresh[0]!;
    const text = fresh.length === 1
      ? `Use Lens to address ${first.label} in ${basename(first.path)}`
      : `Use Lens to address my open selections in ${files.join(" and ")}`;
    offering = true;
    pi.events?.emit("prompt:offer", { source: OFFER_SOURCE, text });
  };

  const schedule = (): void => {
    pruneEditServices();
    if (!ctxRef) return;
    pending ??= setTimeout(render, 150);
  };

  /** Whether this session's agent worked in a notebook during one of the last FULL_PROMPTS prompts. */
  const recent = (path: string): boolean => prompts - (touchedAt.get(path) ?? Number.NEGATIVE_INFINITY) < FULL_PROMPTS;

  /** The followed notebooks that are connected (only this session's with `own`), the current one first. */
  const stateEntries = (own = false) =>
    (watcher?.followed() ?? [])
      .filter((f) => f.connection === "connected" && f.notebook.ready && (!own || f.engaged))
      // Ranked, so the first is the current one. It is in full, and so is every other notebook the
      // agent worked in during the last few prompts; the rest are outlines, so the block stays small.
      .map((f, i) => ({ notebook: f.notebook, attachment: f.attachment, current: i === 0, full: i === 0 || recent(f.attachment.path), seenSeq: seen.get(f.attachment.path) ?? 0 }));

  const setMode = (mode: Mode): void => {
    pi.appendEntry(ENTRY, { mode });
    watcher?.setMode(mode);
    schedule();
  };

  pi.on("session_start", async (_event, ctx) => {
    cellOperations.clearKernelInspections();
    agentTarget = undefined;
    targetSeq = 0;
    viewStates.clear();
    ctxRef = ctx;
    herdr = ctx.mode === "tui" ? new HerdrHold(pi.events) : undefined;
    disposeEditServices();
    await watcher?.stop();
    config = normalizeExecutionConfig(loadConfig("marimo", DEFAULT_CONFIG, ctx.cwd), message => ctx.ui.notify(message, "warning"));
    preferences.configure(config.view, message => ctx.ui.notify(message, "warning"));
    setIcons(config.view.icons !== false);
    const maxNotebooks = Math.max(1, Math.min(32, Math.floor(Number(config.maxNotebooks) || DEFAULT_CONFIG.maxNotebooks)));
    watcher = new MarimoWatcher({ io: nodeIo(), cwd: ctx.cwd, maxNotebooks, onChange: schedule });
    const branch = ctx.sessionManager.getBranch() as Entry[];
    watcher.mode = savedMode(branch) ?? { kind: "auto" };
    // A forked session (a worktree's) leaves its parent's notebooks from other checkouts behind.
    let realCwd = ctx.cwd;
    try { realCwd = realpathSync(ctx.cwd); } catch { /* compare as given */ }
    const parentCwd = parentCwdOf(ctx.sessionManager.getHeader?.());
    const engaged = restoredList(branch, "engaged", ctx.cwd, realCwd, parentCwd);
    const included = restoredList(branch, "included", ctx.cwd, realCwd, parentCwd);
    watcher.engage(engaged.paths);
    watcher.include(included.paths);
    if (included.dropped) saveList("included");
    if (engaged.dropped) saveList("engaged");
    watcher.start();
    executions.start(ctx, config);
    executions.update(watcher.followed());
    if (ctx.mode === "tui") {
      ctx.ui.setWidget("pi-marimo-tui", (tui) => { tuiRef = tui; return { render: () => [], invalidate() {} }; });
      split.listen(ctx);
    }
    source.resetHosts();
    bindPill();
    offer();
  });

  // The user's next message: failed runs they had a chance to see stop alerting.
  pi.on("input", (event) => {
    if ((event as { source?: string }).source === "interactive") source.seen();
  });

  pi.on("session_shutdown", async () => {
    cellOperations.clearKernelInspections();
    executions.shutdown();
    pairInbox.dispose();
    editors.dispose();
    disposeEditServices();
    widgetSender.dispose();
    syntax.dispose();
    diagrams.dispose();
    inspectOff?.();
    inspectOff = undefined;
    disposeCharts();
    split.shutdown();
    targetListeners.clear();
    viewStates.clear();
    agentTarget = undefined;
    targetSeq = 0;
    wasBusy = new Set();
    Painter.for(tuiRef)?.retire();
    // The browsers end with the session: a reload would otherwise leave them running with no owner.
    stopSharedChrome();
    stopSharedPlotly();
    chartComponents.clear();
    const previousContext = ctxRef;
    ctxRef = undefined;
    const previousWatcher = watcher;
    watcher = undefined;
    if (pending) clearTimeout(pending);
    if (ticker) clearInterval(ticker);
    pending = ticker = undefined;
    await herdr?.apply(hold.release());
    bg.stopAll();
    if (previousContext?.mode === "tui") pi.events?.emit(ACTIVITY_GONE, { id: source.section.id });
    ownPill.dispose();
    source.resetHosts();
    await previousWatcher?.stop();
    for (let i = 0; i < lastStatus.length; i++) previousContext?.ui.setStatus(statusKey(i), undefined);
    previousContext?.ui.setStatus(LENS_STATUS_KEY, undefined);
    lastStatus = [];
    lastLensStatus = undefined;
    lensSeen.clear();
    ambiguous.clear();
    touchedAt.clear();
    prompts = 0;
    offering = busy = false;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    prompts++;
    if (!watcher) return;
    watcher.refresh();
    await watcher.settle(2000);
    const entries = stateEntries(true);
    const others = watcher.followed().filter((f) => !f.engaged && f.connection === "connected").map((f) => f.attachment.path);
    // Bring the running list up to date first: a cell may have started within the last render's debounce.
    if (ctxRef) bg.external(watcher.followed(), ctxRef.cwd);
    const note = others.length ? `Other marimo notebooks open under this directory, not used in this session (work in one through marimo-pair to follow it): ${others.join(", ")}` : "";
    executions.update(watcher.followed());
    const activeExecutions = executions.beforeTurn();
    const runningPaths = watcher.followed().filter(f => kernelBusy(f) || executionActivity(f).running).map(f => f.canonicalPath ?? f.attachment.path);
    const runningHint = runningPaths.length ? `To resume when notebook work finishes, use marimo_watch with its notebook path: ${runningPaths.join(", ")}. Read results with marimo_execution; do not poll a busy kernel with Python.` : "";
    const frame = captureContext(snapshotSections(entries, { refresh: "prompt", runningTime: "started" }), note, [activeExecutions, runningHint].filter(Boolean).join("\n"));
    // `context: false` affects automatic snapshots, not real tool results or completion messages.
    const state = config.context !== false ? contextMessage(frame, ctx.sessionManager.buildContextEntries(), config.contextMode === "full" ? "full" : "changes") : undefined;
    // A completion follow-up resumes the same request, so the agent's changes stay marked.
    if (clearsAgentChanges(event)) for (const f of watcher.followed()) f.notebook.markPrompt();
    if (!state) return undefined;
    return { message: { customType: MESSAGE_TYPE, ...state, display: false } };
  });

  pi.on("session_before_compact", (event) => {
    if (!watcher || config.context === false) return;
    const sections = snapshotSections(stateEntries(true), { refresh: "prompt", runningTime: "started" });
    const notebooks = sections.notebooks.map(block => ({ identity: block.lines[0] ?? block.key, lines: block.lines }));
    const facts = notebookCompactionContext(notebooks, executions.compactionRecords());
    if (!facts) return;
    const messages = event.preparation.isSplitTurn ? event.preparation.turnPrefixMessages : event.preparation.messagesToSummarize;
    messages.push({ role: "custom", customType: "pi-marimo-compaction-facts", content: facts, display: false, timestamp: Date.now() });
  });

  /**
   * marimo_execute and marimo_cells take a notebook path: one not followed yet is opened before the
   * tool runs (a waiting server gets its kernel, else Pi starts one), as `/marimo edit` would. A
   * missing .py file is created only by a marimo_cells apply of nothing but creates. Returns why the
   * call is blocked, if it is.
   */
  const openForTool = async (toolName: string, input: unknown, cwd: string): Promise<string | undefined> => {
    const sel = (input ?? {}) as { notebook?: unknown; url?: unknown; action?: unknown; changes?: unknown };
    const notebook = typeof sel.notebook === "string" ? sel.notebook.trim() : "";
    const url = typeof sel.url === "string" && sel.url.trim() ? sel.url.trim() : undefined;
    if (!notebook || !watcher || watcher.mode.kind === "off") return undefined;
    if (toolName === "marimo_cells" && sel.action !== "inspect" && sel.action !== "apply") return undefined;
    try {
      executions.resolveNotebook({ notebook, ...(url ? { url } : {}) });
      return undefined; // Followed already (or ambiguous: the tool says so).
    } catch { /* not followed: open it */ }
    const abs = resolve(cwd, notebook);
    const real = await realpath(abs).catch(() => abs);
    // A bare name matches waiting servers by file name only when the working directory has no such file.
    const bare = basename(notebook) === notebook && !existsSync(abs);
    const waiting = watcher.waiting().filter((w) => (!url || sameServer(url, w.url)) && (w.path === abs || w.canonicalPath === abs || w.canonicalPath === real || (bare && basename(w.path) === notebook)));
    if (waiting.length > 1) return `marimo: several servers wait for ${notebook} (${waiting.map((w) => `${w.path} at ${w.url}`).join(", ")}); pass its full path or url`;
    try {
      if (waiting.length === 1) {
        await attachWaiting(waiting[0]!);
        return undefined;
      }
      if (url) return undefined; // A named server with no such notebook: the tool reports it.
      if (!existsSync(abs)) {
        const changes = Array.isArray(sel.changes) ? sel.changes as Array<{ kind?: unknown }> : [];
        const creates = toolName === "marimo_cells" && sel.action === "apply" && changes.length > 0 && changes.every((c) => c?.kind === "create");
        if (!creates || !abs.endsWith(".py")) return `marimo: ${abs} does not exist. Pass the notebook's path; to make a new notebook, call marimo_cells apply with its .py path and only create changes.`;
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, NOTEBOOK_TEMPLATE, { flag: "wx" });
      }
      const { followed, url: at } = await openNotebook(abs, cwd, () => undefined);
      return followed ? undefined : `marimo: ${basename(abs)} is running${at ? ` at ${at}` : ""}, but Pi could not follow it yet; try again shortly`;
    } catch (e) {
      return `marimo: could not open ${notebook}: ${e instanceof Error ? e.message : String(e)}`;
    }
  };

  // Native execution engages its selected notebook directly. Python and cell source are not shell commands.
  const shellTargets = (event: { toolName: string; input?: unknown }) =>
    event.toolName === "marimo_cells" || event.toolName === "marimo_execute" ? [] : pairTargets(JSON.stringify(event.input ?? {}));

  // The notebook this session's agent works in (through marimo-pair) becomes current for this
  // session, whatever other sessions or the browser do. Nested calls (codemode) arrive here too.
  // A call that could mean several followed notebooks counts for none: say so on the result of the
  // top-level call (a codemode script's, for its nested calls), naming the flags for each.
  const cellOperationRoots = new Set<string>();
  pi.on("tool_call", async (event) => {
    if (event.toolName === "marimo_cells") cellOperationRoots.add(event.toolCallId.split("/")[0]!);
    if (event.toolName === "marimo_execute" || event.toolName === "marimo_cells") {
      const reason = ctxRef ? await openForTool(event.toolName, event.input, ctxRef.cwd) : undefined;
      return reason ? { block: true, reason } : undefined;
    }
    const targets = shellTargets(event);
    if (!targets.length || !watcher) return undefined;
    const owner = watcher;
    // A marimo-pair call at a server whose notebook is open in no browser: open it here first (no browser needed).
    const unopened = waitingFor(targets);
    if (unopened.length) {
      const results = await Promise.allSettled(unopened.map((w) => attachWaiting(w)));
      const failure = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failure) return { block: true, reason: `marimo: ${failure.reason instanceof Error ? failure.reason.message : String(failure.reason)}` };
    }
    if (watcher !== owner) return undefined;
    const before = watcher.engaged().length;
    watcher.touch(targets);
    if (watcher.engaged().length !== before) saveList("engaged");
    for (const path of watcher.targeted(targets)) touchedAt.set(path, prompts);
    const candidates = targets.map((t) => watcher!.ambiguous(t)).find((c) => c.length);
    if (candidates) {
      const root = String((event as { toolCallId?: unknown }).toolCallId ?? "").split("/")[0]!;
      if (root) ambiguous.set(root, ambiguityNote(candidates));
    }
    // The marimo-pair skill tells the agent to run its code through bash. When every notebook the
    // call names is followed, marimo_execute can run the same code: send the agent there instead.
    // Calls at notebooks not followed yet (discovery, a server just attached) still go through.
    const files = watcher.targeted(targets);
    if (event.toolName === "bash" && !candidates && files.length === targets.length && typeof pi.getActiveTools === "function" && pi.getActiveTools().includes("marimo_execute")) {
      pairHinted = true;
      const names = [...new Set(files.map((p) => basename(p)))].join(", ");
      return { block: true, reason: `${REDIRECT} Call marimo_execute with notebook "${names}" and the same Python as code.` };
    }
    const input = event.input as { command?: unknown } | undefined;
    if ((event.toolName === "bash" || event.toolName === "bg_run") && typeof input?.command === "string") {
      const resolved = owner.resolvedTargets(pairDispatchTargets(input.command)).filter((f) => f.connection === "connected" && f.notebook.ready);
      const last = resolved.at(-1);
      if (last) publishAgentTarget(last);
    }
    return undefined;
  });

  /** Notes owed to a top-level call, from it or its nested calls: the marimo_execute hint, cells left unrun. */
  const owed = new Map<string, string[]>();
  const owe = (root: string, text: string | undefined) => { if (text) owed.set(root, [...(owed.get(root) ?? []), text]); };
  let pairHinted = false;
  const lastUnrun = new Map<string, string>();
  /** Which cells the agent changed in notebooks it worked in this prompt have not run (said once per set). */
  const unrunNote = async (neutral: boolean): Promise<string | undefined> => {
    const touched = () => (watcher?.followed() ?? []).filter((f) => touchedAt.get(f.attachment.path) === prompts);
    if (!touched().some((f) => f.notebook.agentChanges.size)) return undefined;
    // A run started in the same call reports its queued cells a moment after the call returns.
    await new Promise((r) => setTimeout(r, 300));
    const lines: string[] = [];
    for (const f of touched()) {
      const cells = f.notebook.unrunAgentCells();
      const key = cells.map((c) => `${c.id}:${c.code.length}`).join(",");
      if (!cells.length) { lastUnrun.delete(f.attachment.path); continue; }
      if (lastUnrun.get(f.attachment.path) === key) continue;
      lastUnrun.set(f.attachment.path, key);
      const names = cells.map((c) => (c.name !== "_" ? c.name : c.id));
      const list = names.length > 10 ? `${names.slice(0, 10).join(", ")} and ${names.length - 10} more` : names.join(", ");
      const one = cells.length === 1;
      const evidence = `pi-marimo: in ${basename(f.attachment.path)}, ${one ? "1 cell you changed has" : `${cells.length} cells you changed have`} not run since: ${list}. The user sees ${one ? "its" : "their"} old output (or none) until ${one ? "it runs" : "they run"}.`;
      lines.push(neutral ? evidence : `${evidence} Run ${one ? "it" : "them"} with ctx.run_cell unless that is slow; if you leave ${one ? "it" : "them"}, tell the user.`);
    }
    return lines.length ? lines.join("\n") : undefined;
  };

  pi.on("tool_result", async (event) => {
    const root = event.toolCallId.split("/")[0]!;
    const nested = event.toolCallId.includes("/");
    const viaBash = shellTargets(event).length > 0;
    const pairCall = viaBash || event.toolName === "marimo_execute";
    let changed = false;
    const content = event.content.map((c) => {
      if (!viaBash || c.type !== "text") return c;
      const text = stripScratchLens(c.text);
      if (text === c.text) return c;
      changed = true;
      return { ...c, text };
    });
    if (pairCall) {
      if (viaBash && event.toolName === "bash" && !pairHinted && typeof pi.getActiveTools === "function" && pi.getActiveTools().includes("marimo_execute")) {
        pairHinted = true;
        owe(root, PAIR_HINT);
      }
      owe(root, await unrunNote(cellOperationRoots.has(root)));
    }
    const structured = event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {};
    if (nested) return changed ? { content, ...structured } : undefined;
    const notes = [...(ambiguous.has(root) ? [ambiguous.get(root)!] : []), ...(owed.get(root) ?? [])];
    ambiguous.delete(root);
    owed.delete(root);
    cellOperationRoots.delete(root);
    if (!notes.length && !changed) return undefined;
    return { content: [...content, ...notes.map((text) => ({ type: "text" as const, text }))], ...structured };
  });

  pi.on("agent_start", () => {
    busy = true;
    offering = false;
    void herdr?.apply(hold.begin(Date.now()));
    bg.resetHold();
  });

  // The agent is done for now: a cell it started that still runs holds the pane's attention.
  pi.on("agent_settled", (_event, ctx) => {
    if (!watcher || ctx.isIdle() !== true) return;
    busy = false;
    schedule();
    void herdr?.apply(hold.end(watcher.followed(), Date.now()));
    bg.noteCovered(hold.paths);
    executions.settled();
  });

  pi.on("message_end", (event) => executions.messageDelivered(event.message));

  // Browser edits made after this point are flagged as new in the next turn.
  pi.on("agent_end", () => {
    for (const f of watcher?.followed() ?? []) seen.set(f.attachment.path, f.notebook.seq);
  });

  pi.registerEntryRenderer<ChartEntry>(CHART_ENTRY, (entry, _options, theme) => {
    if (!entry.data) return undefined;
    const known = chartComponents.get(entry.id);
    if (known) return known;
    const chart = new ChatChart(entry.data, theme, () => tuiRef?.requestRender(), undefined, () => tuiRef);
    chartComponents.set(entry.id, chart);
    return chart;
  });

  pi.registerTool({
    name: "marimo_chart",
    label: "Chart",
    description: "Show a chart from a followed marimo notebook in the chat transcript, where the user sees it inline (Plotly live, others as pictures), and get its picture back so you can check it. Use it whenever you would show the user a notebook chart, and with show: false to look at a cell's charts yourself (several figures in tabs or stacks come back as up to 4 pictures) instead of saving figures to files. Give the cell by name or id; the notebook only when several are followed.",
    promptSnippet: "Show a notebook chart inline in the transcript, or look at it yourself",
    parameters: Type.Object({
      cell: Type.String({ description: "The cell whose output is the chart: its name or id" }),
      notebook: Type.Optional(Type.String({ description: "The notebook's file name or path, when several are followed" })),
      show: Type.Optional(Type.Boolean({ description: "false: only you see the pictures; nothing goes into the transcript (default true)" })),
    }),
    async execute(_id, params) {
      const { f, cell } = findChartCell(params.cell, params.notebook);
      const shown = params.show !== false ? await chartEntry(params.cell, params.notebook) : undefined;
      if (shown) pi.appendEntry(CHART_ENTRY, shown);
      const { pngs, total } = await chartPictures(cell.output);
      const label = cell.name !== "_" ? cell.name : cell.id;
      const how = shown ? (shown.plotly ? "live (Plotly)" : shown.png ? "as a picture" : shown.note ?? "") : "";
      const head = shown ? `Showed ${shown.label} from ${basename(shown.path)} in the transcript ${how}.` : `Looked at ${label} from ${basename(f.attachment.path)} (not shown to the user).`;
      const tail = pngs.length
        ? `${pngs.length === 1 ? "Its picture follows" : `${pngs.length} pictures follow`}${total > pngs.length ? ` (the first ${pngs.length} of ${total})` : ""}.`
        : cell.output ? `No picture: the cell's output is ${cell.output.text}.` : "No picture: the cell has no output; run it first.";
      return {
        content: [{ type: "text" as const, text: `${head} ${tail}` }, ...pngs.map((data) => ({ type: "image" as const, data, mimeType: "image/png" }))],
        details: { cell: cell.id, pictures: pngs.length },
      };
    },
    renderResult(result, _options, theme) {
      const first = result.content.find((c) => c.type === "text") as { text: string } | undefined;
      return new Text(theme.fg("dim", first?.text ?? ""), 0, 0);
    },
  });

  pi.registerCommand("marimo", {
    description: `Choose and open marimo notebooks (${SUBCOMMANDS.map(([name]) => name).join(", ")})`,
    getArgumentCompletions: async (prefix) => {
      const edit = /^edit\s+(.*)$/u.exec(prefix);
      if (edit) {
        const files = await findNotebookFiles(ctxRef?.cwd ?? process.cwd()).catch(() => []);
        return files.filter((f) => f.startsWith(edit[1] ?? "")).map((f) => ({ value: `edit ${f}`, label: f }));
      }
      return SUBCOMMANDS.filter(([name]) => name.startsWith(prefix.trim())).map(([value, description]) => ({ value, label: value, description }));
    },
    handler: async (args, ctx) => {
      if (!watcher) return;
      const arg = args.trim();
      const word = arg.split(/\s+/u)[0] ?? "";
      if (word && !SUBCOMMANDS.some(([name]) => name === word)) {
        ctx.ui.notify(`marimo: unknown subcommand "${word}". Use one of: ${SUBCOMMANDS.map(([name]) => name).join(", ")}, or /marimo alone to pick notebooks.`, "warning");
        return;
      }
      if (word === "watch" || word === "unwatch" || word === "executions") {
        const ref = arg.slice(word.length).trim();
        try {
          executions.update(watcher.followed());
          if (word === "unwatch" && !ref) { ctx.ui.notify("marimo: /marimo unwatch <execution id>", "info"); return; }
          const result = word === "watch" ? await executions.watch(ref ? { notebook: ref } : {}) : word === "unwatch" ? executions.unsubscribe(ref) : executions.status();
          pi.sendMessage({ customType: EXECUTIONS_MESSAGE, content: result.content.map(part => part.text).join("\n"), display: true, details: { ...result.details, action: word === "unwatch" ? "unsubscribe" : word === "watch" ? "watch" : "status" } }, { triggerTurn: false });
        } catch (error) { ctx.ui.notify(`marimo: ${error instanceof Error ? error.message : String(error)}`, "warning"); }
        return;
      }
      if (word === "chart") {
        const ref = arg.slice(5).trim();
        if (!ref) { ctx.ui.notify("marimo: /marimo chart <cell name or id>", "info"); return; }
        try { pi.appendEntry(CHART_ENTRY, await chartEntry(ref)); } catch (e) { ctx.ui.notify(`marimo: ${e instanceof Error ? e.message : String(e)}`, "warning"); }
        return;
      }
      if (word === "inspect") {
        if (!inspectLatest(ctx.ui)) ctx.ui.notify("marimo: no live chart in the transcript (/marimo chart <cell> shows one)", "info");
        return;
      }
      if (word === "attach") { pairInbox.reattach(); schedule(); ctx.ui.notify("marimo: reattaching to notebook messages", "info"); return; }
      if (word === "auto") { setMode({ kind: "auto" }); ctx.ui.notify("marimo: following every notebook open under this directory", "info"); return; }
      if (word === "off") { setMode({ kind: "off" }); ctx.ui.notify("marimo: off", "info"); return; }
      const rest = arg.slice(word.length).trim();
      if (word === "view") {
        if (rest) {
          const f = watcher.followed().find((o) => o.attachment.path.endsWith(rest) || o.canonicalPath?.endsWith(rest));
          if (!f) ctx.ui.notify(`marimo: no followed notebook matches ${rest}`, "info");
          else await openView(notebookKey(f), ctx.ui);
          return;
        }
        const path = source.busiest();
        if (!path) ctx.ui.notify("marimo: no notebook followed", "info");
        else await openView(path, ctx.ui);
        return;
      }
      if (word === "split") {
        const f = rest ? watcher.followed().find((o) => o.attachment.path.endsWith(rest) || o.canonicalPath?.endsWith(rest)) : undefined;
        if (rest && !f) { ctx.ui.notify(`marimo: no followed notebook matches ${rest}`, "info"); return; }
        if (!rest && split.isOpen) { split.closeByUser(); return; }
        const key = f ? notebookKey(f) : source.busiest();
        if (!key) { ctx.ui.notify("marimo: no notebook followed", "info"); return; }
        split.open(ctx, key, { focus: true });
        return;
      }
      if (word === "edit") {
        let file = rest;
        if (!file) {
          const files = await findNotebookFiles(ctx.cwd);
          if (!files.length) { ctx.ui.notify("marimo: no marimo notebook under this directory; /marimo new <file> creates one", "info"); return; }
          const choice = await ctx.ui.select("Open which notebook?", files);
          if (!choice) return;
          file = choice;
        }
        const abs = resolve(ctx.cwd, file);
        if (!existsSync(abs)) { ctx.ui.notify(`marimo: ${file} does not exist; /marimo new ${file} creates it`, "warning"); return; }
        await openFile(abs, ctx);
        return;
      }
      if (word === "new") {
        if (!rest) { ctx.ui.notify("marimo: /marimo new <file.py>", "info"); return; }
        if (!rest.endsWith(".py")) { ctx.ui.notify("marimo: a new notebook needs a .py file", "warning"); return; }
        const abs = resolve(ctx.cwd, rest);
        if (existsSync(abs)) { ctx.ui.notify(`marimo: ${rest} exists; /marimo edit ${rest} opens it`, "warning"); return; }
        try {
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, NOTEBOOK_TEMPLATE, { flag: "wx" });
        } catch (e) {
          ctx.ui.notify(`marimo: could not write ${rest}: ${e instanceof Error ? e.message : String(e)}`, "warning");
          return;
        }
        await openFile(abs, ctx);
        return;
      }
      if (word === "stop") {
        const own = ownServers().list();
        if (!own.length) { ctx.ui.notify("marimo: no notebook server was started by Pi", "info"); return; }
        let picked = rest ? own.find((s) => s.file.endsWith(rest)) : own.length === 1 ? own[0] : undefined;
        if (!picked && rest) { ctx.ui.notify(`marimo: no notebook server Pi started serves ${rest}`, "info"); return; }
        if (!picked) {
          const labels = own.map((s) => `${relativePath(s.file, ctx.cwd)}  (${shortWhere(s.url)})`);
          const choice = await ctx.ui.select("Stop which notebook server?", labels);
          picked = choice === undefined ? undefined : own[labels.indexOf(choice)];
          if (!picked) return;
        }
        ownServers().stop(picked.url);
        ctx.ui.notify(`marimo: stopped ${basename(picked.file)}`, "info");
        return;
      }
      if (word === "open") {
        // The keyboard path to a footer item's click: open a notebook whose server waits in no browser.
        const waiting = watcher.waiting();
        if (!waiting.length) { ctx.ui.notify("marimo: no notebook is waiting to be opened", "info"); return; }
        const labels = waiting.map((w) => `${w.canonicalPath}  (${shortWhere(w.url)})`);
        const choice = waiting.length === 1 ? labels[0] : await ctx.ui.select("Open which notebook?", labels);
        const picked = choice === undefined ? undefined : waiting[labels.indexOf(choice)];
        if (!picked) return;
        openUrl(waitingUrl(picked));
        ctx.ui.notify(`marimo: opening ${basename(picked.path)}`, "info");
        return;
      }
      if (word === "lens") {
        const parts = stateEntries().map((e) => ({ path: e.attachment.path, lines: lensLines(e.notebook) })).filter((p) => p.lines.length);
        ctx.ui.notify(parts.length ? parts.map((p) => [p.path, ...p.lines].join("\n")).join("\n\n") : "marimo: no Lens selections in the followed notebooks", "info");
        return;
      }
      if (word === "diagnose") {
        let followed = watcher.followed();
        if (rest) {
          const full = rest.startsWith("/");
          const matches = followed.filter(f => full
            ? f.canonicalPath === rest || f.attachment.path === rest
            : !rest.includes("/") && basename(f.canonicalPath ?? f.attachment.path) === rest);
          if (matches.length !== 1) {
            ctx.ui.notify(matches.length ? `marimo: ambiguous followed notebook ${rest}` : `marimo: no followed notebook matches ${rest}`, "info");
            return;
          }
          followed = matches;
        }
        const observed = captureConnectionDiagnostics(followed);
        const sessions = await watcher.list().then(rows => Promise.all(rows.map(async row => ({
          ...row, path: await realpath(row.path).catch(() => row.path),
        })))).catch(() => undefined);
        pi.sendMessage({ customType: "pi-marimo-diagnostics", content: connectionDiagnostics(observed, sessions), display: true }, { triggerTurn: false });
        return;
      }
      if (word === "show") {
        const entries = stateEntries();
        ctx.ui.notify(entries.length ? snapshot(entries, { refresh: "prompt" }) : statusLines().join("\n") || "marimo: no notebook attached", "info");
        return;
      }
      // A checklist: pick notebooks to pin one at a time, then Done.
      const open: Array<{ url: string; path: string }> = [...new Map((await watcher.list()).map((n) => [n.path, n])).values()];
      const pinned = new Set(watcher.mode.kind === "pinned" ? watcher.mode.paths : []);
      for (const p of pinned) if (!open.some((n) => n.path === p)) open.push({ url: "", path: p });
      const done = "Done";
      const auto = `Auto: every notebook open under ${ctx.cwd}`;
      const off = "Off";
      for (;;) {
        const labels = open.map((n) => `${pinned.has(n.path) ? "[x]" : "[ ]"} ${n.path}${n.url ? "" : "  (not open)"}`);
        const choice = await ctx.ui.select("Notebooks for Pi to follow (pick to toggle)", [done, ...labels, auto, off]);
        if (choice === undefined) return;
        if (choice === auto) return setMode({ kind: "auto" });
        if (choice === off) return setMode({ kind: "off" });
        if (choice === done) return setMode(pinned.size ? { kind: "pinned", paths: [...pinned] } : { kind: "auto" });
        const notebook = open[labels.indexOf(choice)];
        if (!notebook) continue;
        if (pinned.has(notebook.path)) pinned.delete(notebook.path);
        else pinned.add(notebook.path);
      }
    },
  });
}
