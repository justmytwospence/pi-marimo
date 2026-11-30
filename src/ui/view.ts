// A notebook, full screen (frame.ts), where you read and steer it. A one-line header (kernel state,
// the agent's changes, the last run), then two panes: the outline on the left (outline.ts: the
// headings and a short line per cell) and the selected cell on the right (detail.ts: prose, output,
// error with its traceback, folded code, dataflow). Narrower than SPLIT_MIN columns the outline
// fills the view and Enter drills into the detail (Esc comes back). It follows the running cell
// until you move. Controls are declared in keys.ts and shown by context help.
// The prompts (ask, Python, a Lens note, a widget's value) dock at the bottom (dock.ts).
import { type Component, type Focusable, type TUI, type TuiMouseEvent, type TuiMouseEventResult, isKeyRepeat, colorToHex, CURSOR_MARKER, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { basename } from "../core/io.ts";
import { type ChartRenderer, VegaRenderer as VegaRendererImpl, type VegaRenderer } from "../core/vega.ts";
import { sharedPlotly } from "../core/plotly.ts";
import { LiveCharts } from "./live-charts.ts";
import { Painter } from "./painter.ts";
import { type Cell, truncate } from "../core/notebook.ts";
import type { SaveReceipt } from "../core/edit-cell.ts";
import { InlineEditorManager, type InlineEditorHost } from "./inline-editor.ts";
import { outputLeaves, summarizeOutput, type CellOutput, type TableData, type Widget } from "../core/output.ts";
import { elapsed, shortWhere } from "../core/render.ts";
import type { Followed } from "../core/watcher.ts";
import { kernelStateParts, lensParts } from "../bg.ts";
import { INPUT_CONTEXT } from "../activity.ts";
import { interruptKey, notebookKey, notebookPath } from "./identity.ts";
import type { FrameTheme } from "../frame.ts";
import { banner, row as frameRow, CONTENT_LEFT, bodyWidth } from "./notebook-frame.ts";
import { type CodeBlockState, codePanelRows, scrollCode } from "./code.ts";
import type { SyntaxHighlighter, SyntaxTheme } from "./syntax.ts";
import type { MermaidRenderer } from "../core/mermaid.ts";
import { mermaidRows } from "./outputs.ts";
import type { EditorFactoryFn } from "../editor-contract.ts";
import { ArmedActions } from "./armed.ts";
import { Dock, type DockSpec } from "./dock.ts";
import { type Part, detailRows } from "./detail.ts";
import { Help, type HelpState } from "./help.ts";
import { Palette, compositePalette, paletteBounds, type PaletteBounds, type PaletteState } from "./palette.ts";
import { MessageView, messagePreview, type MessageState } from "./message.ts";
import { clean, oneLine } from "./text.ts";
import { commandFor, commandKey, footerTokens, paletteInput, type Command, type CommandMode } from "./keys.ts";
import { type PaneTheme, outlineRows, spinner } from "./outline.ts";
import { chainCells } from "./chain-outline.ts";
import { MAX_WIDGETS, type Row, type RowOptions, firstLine, foldedCells, selectableCells } from "./rows.ts";
import { cellTitle } from "./titles.ts";
import type { ScratchEvent, ScratchResult } from "../core/kernel.ts";
import { columnCard, rowCard, tableLines, tableViewport, orderedColumns } from "./table.ts";
import { type TableRpc, type TableSession, parseFilter, tableSession } from "./table-session.ts";
import { variableList, variableRows, variableDetailRows, type VariableSort } from "./variables.ts";
import type { PackagePaneState } from "./packages.ts";
import { PackagesController } from "./view-packages.ts";
import { VariablesController } from "./view-variables.ts";
import { WidgetController } from "./view-widgets.ts";
import { TableController } from "./view-tables.ts";
import type { ViewHost } from "./view-host.ts";
import type { PackageClient, PackageSnapshot } from "../core/packages.ts";
import { SessionPreferences, type ViewPreferences } from "./settings.ts";
import { duration } from "./time.ts";
import { type WidgetAction, nextValue, typeable, typedValue, widgetHit, widgetValue } from "./widgets.ts";

export { notebookLines, outlineRows } from "./outline.ts";
export { detailRows } from "./detail.ts";
export { selectableCells, type Row, type RowOptions } from "./rows.ts";

/** Banner, header, footer. */
const CHROME = 3;
const TICK_MS = 100;
/** The row the panes start at: banner, header. */
const ROWS_TOP = 2;
/** From this many columns the outline and the detail sit side by side; narrower, one at a time. */
const SPLIT_MIN = 100;
/** The outline's width in the split: a third of the view, within limits. */
const outlineWidth = (width: number): number => Math.max(28, Math.min(44, Math.floor((width - 4) * 0.32)));
/** Rows the stacked outline takes above the detail: about a third of the page, odd (as many rows above the cursor as below it), 1 to 9. */
const stackedOutlineRows = (page: number): number => {
  const rows = Math.max(1, Math.min(9, Math.round(page * 0.3), page - 4));
  return rows % 2 ? rows : rows - 1;
};
/** Columns before a widget's control: its glyph and a space, from the central content origin. */
const WIDGET_TEXT = 2;
/** Between the panes. */
const SEPARATOR_WIDTH = 3;
/** Lines of a scratch run shown above its prompt, at most. */
const SCRATCH_ROWS = 12;

/** One cell or its whole section in the detail: the choice holds for the rest of the Pi process. */
let sectionMode: boolean | undefined;

/** What the docked view needs from the split that hosts it. */
export interface DockedHost { focused(): boolean; focusMain(): void; locked?(): boolean }

export interface AgentNotebookTarget { seq: number; key: string }
export type NotebookFollowMode = "docked" | "always" | "manual";

/** The view's own state, carried over when it moves between full screen and docked. */
export interface ViewState {
  notebookFollowOverride?: boolean;
  seenNotebookTarget?: number;
  lastInput?: number;
  cursor?: string;
  follow: boolean;
  scroll: number;
  detailScroll: number;
  codeOpen: string[];
  folded: string[];
  diffs: string[];
  section: boolean;
  filter: string;
  chain?: boolean;
  chainOrder?: "file" | "run";
  typing?: boolean;
  findFrom?: string;
  packageTyping?: boolean;
  mode: "cells" | "variables" | "packages";
  packagePane?: PackagePaneState;
  packageSnapshot?: PackageSnapshot;
  packageTree?: unknown;
  packageTreeError?: string;
  varCursor?: string;
  varFilter: string;
  varSort?: VariableSort;
  varDetail?: boolean;
  varScroll?: number;
  varListScroll?: number;
  codeOffsets?: Array<[string, CodeBlockState]>;
  diagramSources?: string[];
  disclosures?: Array<[string, boolean]>;
  sectionCodeOpen?: string[];
  sectionCodeFolded?: string[];
  focusedBlock?: string;
  preferences?: ViewPreferences;
  timing?: boolean;
  help?: HelpState;
  lastHelp?: HelpState;
  palette?: PaletteState;
  message?: MessageState;
  note?: string;
  table?: { cell: string; objectId: string };
  widget?: { cell: string; index: number; sub: number };
}

export interface ViewActions {
  agentTarget?(): AgentNotebookTarget | undefined;
  onAgentTarget?(listener: () => void): () => void;
  followNotebooks?: NotebookFollowMode;
  notebookStates?: Map<string, ViewState>;
  packages?(f: Followed): Promise<PackageClient>;
  preferences?: SessionPreferences;
  syntax?: SyntaxHighlighter;
  diagrams?: MermaidRenderer;
  /** Set when the view is docked beside the chat. */
  docked?: DockedHost;
  /** Start from this state (a view that moved between full screen and docked). */
  initial?: ViewState;
  /** `|` in the full-screen view: dock it beside the chat. */
  dock?(key: string, state: ViewState): void;
  /** `|` in the docked view: back to full screen. */
  undock?(key: string, state: ViewState): void;
  /** The notebooks followed now. */
  followed(): Followed[];
  interrupt(f: Followed): Promise<void>;
  /** Native request state includes scratch work that has no document-cell status. */
  executionActivity?(f: Followed): { running: boolean; detail: string[] };
  openInBrowser(f: Followed): void;
  /** Runs these cells (id and current code) in the notebook's kernel. */
  run?(f: Followed, cells: Array<{ id: string; code: string }>): Promise<void>;
  /** The servers standing for this notebook (pi-bg's, and one Pi started). */
  servers?(f: Followed): string[];
  /** Stops the servers standing for this notebook; how many. */
  stopServers?(f: Followed): number;
  /** How the notebook's last run went: `ran 2m 3s · 1 error · 5m ago`. */
  lastRun?(f: Followed): string | undefined;
  /** Whether the main agent is working now. */
  agentBusy?(): boolean;
  /** Sends the main agent a message about the notebook (and the cell). */
  ask?(f: Followed, cell: Cell | undefined, text: string): void;
  /** Runs Python in the notebook's kernel, streaming what it prints. */
  scratch?(f: Followed, code: string, onEvent: (e: ScratchEvent) => void, signal: AbortSignal): Promise<ScratchResult>;
  /** Sets one of a cell's widgets. */
  setWidget?(f: Followed, cell: Cell, widget: Widget, value: unknown): void;
  /** Marks a cell for the agent as a Lens selection; resolves with its label. */
  mark?(f: Followed, cell: Cell, note: string): Promise<string>;
  /** Removes a Lens selection. */
  unmark?(f: Followed, selectionId: string): Promise<void>;
  /** Run Plotly figures live (default); false draws them as pictures. */
  liveCharts?: boolean;
  /** Start with the whole section in the detail pane (O toggles it). */
  outputs?: boolean;
  /** Cells' code open (default) or folded to its preview; B flips one cell. */
  code?: "open" | "folded";
  /** The run chain view's order (default file), and whether a run turns it on while following. */
  chainOrder?: "file" | "run";
  chainFollow?: "manual" | "wave";
  /** When following resumes on its own after you move away: "agent" (default) when the agent starts a turn or a run during
   * one, "always" at any new run, "manual" only with `f`. Never within a few seconds of your last key, nor in an editor or prompt. */
  autoFollow?: "agent" | "always" | "manual";
  /** A marimo table's kernel functions (search, summaries...), for driving tables. */
  table?: TableRpc;
  /** Writes a table's selection to the kernel as the browser does. */
  setTableSelection?(f: Followed, cell: Cell, objectId: string, value: unknown[]): void;
  /** Saves the whole table as CSV in Pi's working directory; resolves with the file name. */
  saveTable?(f: Followed, cell: Cell, objectId: string): Promise<string>;
  editors?: InlineEditorManager;
  saveCell?(f: Followed, cellId: string, code: string, expectedCode: string): Promise<SaveReceipt>;
  deleteCell?(f: Followed, cellId: string, expectedCode: string): Promise<void>;
  runSavedCell?(f: Followed, cellId: string, canonicalCode: string): Promise<void>;
  confirm?(question: string, choices: readonly string[]): Promise<string | undefined>;
  copy?(text: string): void;
  /** Pi's keybindings and the suite's editor, for the docked prompts. */
  keybindings?: unknown;
  editorFactory?: EditorFactoryFn;
}

interface ScratchState {
  code: string;
  lines: ScratchEvent[];
  result?: ScratchResult;
  error?: string;
  running: boolean;
  started: number;
  abort: AbortController;
}

/** `╭─ Notebook nb.py · ctrl+] focus ──╮` for the docked view: no "back" arrow, it sits beside the chat. */
function dockedBanner(file: string, width: number, th: FrameTheme, focused: boolean, hint = ""): string {
  const label = ` Notebook ${file} · ${focused ? "ctrl+] chat" : "ctrl+] focus"}${hint} `;
  return frameRow(th.fg("accent", th.bold(truncateToWidth(label.trim(), bodyWidth(width)))), width, th);
}

/** Following does not resume within this long of your last key in the view. */
const FOLLOW_GRACE_MS = 5000;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class NotebookView implements Component, Focusable {
  private cellListScroll = 0;
  private varListScroll = 0;
  private get scroll(): number { return this.mode === "variables" ? this.varListScroll : this.cellListScroll; }
  private set scroll(value: number) { if (this.mode === "variables") this.varListScroll = value; else this.cellListScroll = value; }
  private follow = true;
  /** When the view last took a key, so following never resumes under your hands. */
  private lastInput = 0;
  private notebookFollowOverride?: boolean;
  private seenNotebookTarget?: number;
  private readonly notebookStates: Map<string, ViewState>;
  private unsubscribeTarget?: () => void;
  private agentWasBusy = false;
  private cursor: string | undefined;
  /** Cells whose code is flipped from the default (`view.code`). */
  private codeOpen = new Set<string>();
  private sectionCodeOpen = new Set<string>();
  private sectionCodeFolded = new Set<string>();
  private codeOffsets = new Map<string, CodeBlockState>();
  private diagramSources = new Set<string>();
  /** Collapsible output sections the user opened or closed, by block id. */
  private disclosures = new Map<string, boolean>();
  private focusedBlock: string | undefined;
  private diagramBlocks = new Set<string>();
  private readonly preferences: SessionPreferences;
  private readonly editors: InlineEditorManager;
  private readonly ownsEditors: boolean;
  private unbindEditor?: () => void;
  private _focused = true;
  get focused(): boolean { return this._focused; }
  set focused(value: boolean) { this._focused = value; this.editors?.setFocused(value); }
  get editing(): boolean { return this.editors.active; }
  private readonly renderReady = () => { if (!this.closed) this.tui.requestRender(); };
  private readonly renderDiagram = (source: string, options: RowOptions & { blockId: string }): Row[] => {
    this.diagramBlocks.add(options.blockId);
    if (this.diagramSources.has(options.blockId)) return codePanelRows(source, { ...options, theme: this.theme as SyntaxTheme, syntax: this.actions.syntax, onReady: this.renderReady, language: "mermaid" });
    return mermaidRows(source, this.theme, {
      ...options, bar: "", renderer: this.actions.diagrams,
      appearance: (this.theme as SyntaxTheme).appearance ?? "dark",
    });
  };
  private diagramRows = this.renderDiagram;
  /** The detail's scroll, in its own rows. */
  private detailScroll = 0;
  /** Which cell (and view) the detail last drew, so a new one starts at its top. */
  private detailKey = "";
  private lastOutline: Row[] = [];
  private lastDetail: Row[] = [];
  /** Where the panes are: the outline's width, the detail's left column, which panes show. */
  /**
   * Where the panes are: side by side (`both`), or `stacked` when narrow: a few outline rows around the
   * cursor above a rule, the detail under it, as a mail app's list above its reading pane.
   */
  private panes: { lw: number; detailLeft: number; detailTop: number; outlineHeight: number; shows: "both" | "stacked" } = { lw: 28, detailLeft: 0, detailTop: 0, outlineHeight: 0, shows: "both" };
  private filter = "";
  /** The outline shows only the latest run's cells. */
  private chainView = false;
  private chainOrder: "file" | "run";
  /** Where the cursor row sat in the pane before the order flipped, so it stays put. */
  private keepRow: number | undefined;
  private lastCellRows = new Map<string, number>();
  private lastChainId: number | undefined;
  /** Typing a filter: keys go to it. */
  private typing = false;
  /** Where the cursor was when `/` started, for Esc. */
  private findFrom: string | undefined;
  /** Scroll the cursor's cell into view on the next render (after a move, not after scrolling). */
  private reveal = false;
  private readonly armed = new ArmedActions();
  private note: string | undefined;
  private closed = false;
  private mode: "cells" | "variables" | "packages" = "cells";
  private readonly host!: ViewHost;
  private packages!: PackagesController;
  /** A Pi dialog is up: the view takes no keys. */
  private confirming = false;
  /** The detail shows the cell's whole section. */
  private section: boolean;
  private folded = new Set<string>();
  private diffs = new Set<string>();
  private variables!: VariablesController;
  private widgets!: WidgetController;
  private tables!: TableController;
  /** The focused part of the cursor's cell (n/p), an index into `lastParts`. */
  private part: number | undefined;
  private partCell: string | undefined;
  private scrollToPart = false;
  private lastParts: Part[] = [];
  private help = false;
  private helpView = new Help();
  private palette?: Palette;
  private paletteRect?: PaletteBounds;
  private lastTransient = 0;
  private messageView?: MessageView;
  private messageOverflow = false;
  private timing = false;
  private sourceFocus = false;
  private dock: Dock | undefined;
  private scratch: ScratchState | undefined;
  private lastRows: Row[] = [];
  private lastPage = 0;
  private lastDock = 0;
  private readonly vega: VegaRenderer;
  private readonly plotly: ChartRenderer;
  private readonly live: LiveCharts;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly tui: Pick<TUI, "requestRender"> & { terminal: { rows: number } },
    private readonly theme: FrameTheme,
    private key: string,
    private readonly actions: ViewActions,
    private readonly done: () => void,
    vega: VegaRenderer = new VegaRendererImpl(),
    plotly: ChartRenderer = sharedPlotly(),
    live?: LiveCharts,
  ) {
    this.preferences = actions.preferences ?? new SessionPreferences();
    this.notebookStates = actions.notebookStates ?? new Map();
    this.host = {
      actions,
      current: () => this.current(),
      viewport: () => this.viewport(),
      render: () => this.renderReady(),
      isClosed: () => this.closed,
      setNote: (text) => { this.note = text; },
      showCells: (resetScroll) => { this.mode = "cells"; if (resetScroll) this.scroll = 0; this.reveal = true; },
      openDock: (spec) => this.openDock(spec),
      closeDock: () => this.closeDock(),
      setConfirming: (on) => { this.confirming = on; },
      goTo: (f, id) => this.goTo(f, id),
      cell: (f, id) => f.notebook.cells.get(id),
      move: (by) => this.move(by),
      resetScroll: () => { this.scroll = 0; },
      reveal: () => { this.reveal = true; },
      switchNotebook: (by) => this.switchNotebook(by),
      setMode: (mode) => { this.mode = mode; },
      leave: () => this.leave(),
      copy: (text) => this.copy(text),
      startFind: (from) => { this.typing = true; this.findFrom = from; },
      enterTable: (f, cell) => this.enterTable(f, cell),
      confirm: (question, choices) => this.confirm(question, choices),
      viewKey: () => this.key,
      getDetailScroll: () => this.detailScroll,
      setDetailScroll: (n) => { this.detailScroll = n; },
      outlineWidth: () => this.panes.lw,
      openHelp: () => this.openHelp(),
      showMessage: (text) => { this.messageView = new MessageView({ text, scroll: 0 }); },
      selectCell: (id) => { this.cursor = id; this.follow = false; this.reveal = true; },
      clearPart: () => { this.part = undefined; },
      openValue: (f, cell, w) => this.openValue(f, cell, w),
    };
    this.packages = new PackagesController(this.host);
    this.variables = new VariablesController(this.host);
    this.widgets = new WidgetController(this.host);
    this.tables = new TableController(this.host);
    this.ownsEditors = !actions.editors;
    this.editors = actions.editors ?? new InlineEditorManager();
    const colors = (theme as SyntaxTheme).colors;
    const highlights: NonNullable<InlineEditorHost["highlights"]> = {};
    if (colors) {
      const fg = (key: string) => colors[key] ? colorToHex(colors[key]!) : undefined;
      highlights.Normal = { ...(fg("text") ? { fg: fg("text")! } : {}), ...(fg("toolPendingBg") ? { bg: fg("toolPendingBg")! } : {}) };
      for (const [group, key] of Object.entries({ Comment: "syntaxComment", String: "syntaxString", Number: "syntaxNumber", Statement: "syntaxKeyword", Function: "syntaxFunction", Type: "syntaxType", Operator: "syntaxOperator", Delimiter: "syntaxPunctuation", LineNr: "dim" })) if (fg(key)) highlights[group] = { fg: fg(key)! };
    }
    const editorHost: InlineEditorHost = {
      highlights,
      preferences: () => this.preferences.snapshot(),
      saveCell: (f, id, code, expected) => actions.saveCell ? actions.saveCell(f, id, code, expected) : Promise.reject(new Error("Saving is not available here; your draft is kept")),
      runSavedCell: (f, id, code) => actions.runSavedCell ? actions.runSavedCell(f, id, code) : Promise.reject(new Error("Saved, but not run: running is not available here")),
      confirm: (question, choices) => this.confirm(question, choices),
      copy: text => { if (!actions.copy) throw new Error("Copying is not available here; your draft is kept"); actions.copy(text); },
      changed: this.renderReady,
      note: text => { this.note = text; this.renderReady(); },
      help: () => { this.openHelp(); this.renderReady(); },
      dock: () => { this.toggleDock(); this.renderReady(); },
      numbers: () => this.preferences.update({ lineNumbers: !this.preferences.snapshot().lineNumbers }),
    };
    this.unbindEditor = this.editors.bind(editorHost);
    this.vega = vega;
    this.plotly = plotly;
    this.section = sectionMode ?? actions.outputs ?? false;
    this.chainOrder = actions.chainOrder ?? "file";
    if (actions.initial) this.restore(actions.initial);
    else {
      this.restoreReading(this.notebookStates.get(this.key));
      this.seenNotebookTarget = actions.agentTarget?.()?.seq;
    }
    this.live = live ?? new LiveCharts(() => { if (!this.closed) this.tui.requestRender(); }, undefined, undefined, undefined, () => Painter.for(this.tui), actions.docked ? "base" : "overlay");
    this.unsubscribeTarget = actions.onAgentTarget?.(() => { this.syncNotebookTarget(); this.tui.requestRender(); });
    if (!actions.docked) Painter.for(this.tui)?.setExclusive(true);
    this.tui.requestRender();
    // Ticks fast while a cell runs (the spinner turns), once a second otherwise.
    let ticks = 0;
    this.timer = setInterval(() => {
      if (this.closed) return;
      const f = this.current();
      const busy = !!f && this.kernelBusy(f);
      if (!busy && ++ticks % 10 !== 0) return;
      this.syncConfirmation();
      this.tui.requestRender();
    }, TICK_MS);
    this.timer.unref?.();
  }

  get notebook(): string {
    return this.key;
  }

  snapshot(): ViewState {
    const lastHelp = this.help ? undefined : this.helpView.lastPage();
    return {
      ...(this.notebookFollowOverride !== undefined ? { notebookFollowOverride: this.notebookFollowOverride } : {}),
      ...(this.seenNotebookTarget !== undefined ? { seenNotebookTarget: this.seenNotebookTarget } : {}),
      lastInput: this.lastInput,
      ...(this.cursor !== undefined ? { cursor: this.cursor } : {}),
      follow: this.follow,
      scroll: this.cellListScroll,
      varListScroll: this.varListScroll,
      detailScroll: this.detailScroll,
      codeOpen: [...this.codeOpen],
      folded: [...this.folded],
      diffs: [...this.diffs],
      section: this.section,
      filter: this.filter,
      chain: this.chainView,
      chainOrder: this.chainOrder,
      typing: this.typing,
      ...(this.findFrom ? { findFrom: this.findFrom } : {}),
      packageTyping: this.packages.typing,
      mode: this.mode,
      packagePane: { ...this.packages.pane.state, expanded: [...this.packages.pane.state.expanded], treeCursor: this.packages.pane.treeCursor },
      ...(this.packages.pane.snapshot ? { packageSnapshot: this.packages.pane.snapshot } : {}),
      ...(this.packages.pane.tree ? { packageTree: this.packages.pane.tree } : {}),
      ...(this.packages.pane.treeError ? { packageTreeError: this.packages.pane.treeError } : {}),
      ...(this.variables.cursor !== undefined ? { varCursor: this.variables.cursor } : {}),
      varFilter: this.variables.filter,
      varSort: this.variables.sort, varDetail: this.variables.detail, varScroll: this.variables.scroll,
      codeOffsets: [...this.codeOffsets].map(([id, state]) => [id, { ...state }]),
      diagramSources: [...this.diagramSources],
      disclosures: [...this.disclosures],
      sectionCodeOpen: [...this.sectionCodeOpen],
      sectionCodeFolded: [...this.sectionCodeFolded],
      preferences: this.preferences.snapshot(),
      timing: this.timing,
      ...(this.help ? { help: { ...this.helpView.state } } : lastHelp ? { lastHelp } : {}),
      ...(this.palette ? { palette: { ...this.palette.state } } : {}),
      ...(this.messageView ? { message: { ...this.messageView.state } } : {}),
      ...(this.note ? { note: this.note } : {}),
      ...(this.tables.active ? { table: { ...this.tables.active } } : {}),
      ...(this.widgets.active ? { widget: { ...this.widgets.active } } : {}),
      ...(this.focusedBlock ? { focusedBlock: this.focusedBlock } : {}),
    };
  }

  remember(): void { this.notebookStates.set(this.key, this.snapshot()); }

  private restore(s: ViewState): void {
    this.notebookFollowOverride = s.notebookFollowOverride;
    this.seenNotebookTarget = s.seenNotebookTarget;
    this.lastInput = s.lastInput ?? 0;
    if (s.preferences) this.preferences.update(s.preferences);
    this.timing = s.timing ?? false;
    this.messageView = s.message ? new MessageView(s.message) : undefined;
    this.note = s.note;
    this.help = !!s.help;
    this.helpView = new Help(s.help ?? s.lastHelp);
    this.palette = s.palette ? new Palette(s.palette.mode, s.palette) : undefined;
    this.tables.active = s.table ? { ...s.table } : undefined;
    this.widgets.active = s.widget ? { ...s.widget } : undefined;
    this.section = s.section;
    this.restoreReading(s);
    this.typing = s.typing ?? false;
    this.findFrom = s.findFrom;
    this.mode = s.mode;
    this.packages = new PackagesController(this.host, s.packagePane);
    this.packages.pane.typing = s.packageTyping ?? false;
    this.packages.pane.snapshot = s.packageSnapshot;
    this.packages.pane.tree = s.packageTree;
    this.packages.pane.treeError = s.packageTreeError;
  }

  private restoreReading(s?: ViewState): void {
    this.cursor = s?.cursor;
    this.follow = s?.follow ?? true;
    this.cellListScroll = s?.scroll ?? 0;
    this.varListScroll = s?.varListScroll ?? 0;
    this.detailScroll = s?.detailScroll ?? 0;
    this.codeOpen = new Set(s?.codeOpen ?? []);
    this.folded = new Set(s?.folded ?? []);
    this.diffs = new Set(s?.diffs ?? []);
    this.filter = s?.filter ?? "";
    this.chainView = s?.chain ?? false;
    this.chainOrder = s?.chainOrder ?? this.actions.chainOrder ?? "file";
    this.variables.cursor = s?.varCursor;
    this.variables.filter = s?.varFilter ?? "";
    this.variables.sort = s?.varSort ?? "name";
    this.variables.detail = s?.varDetail ?? false;
    this.variables.scroll = s?.varScroll ?? 0;
    this.codeOffsets = new Map((s?.codeOffsets ?? []).map(([id, state]) => [id, { ...state }]));
    this.diagramSources = new Set(s?.diagramSources ?? []);
    this.disclosures = new Map(s?.disclosures ?? []);
    this.sectionCodeOpen = new Set(s?.sectionCodeOpen ?? []);
    this.sectionCodeFolded = new Set(s?.sectionCodeFolded ?? []);
    this.focusedBlock = s?.focusedBlock;
    this.detailKey = `${s?.cursor ?? ""}\0${this.section}`;
  }

  /** Esc: docked, back to the chat; full screen, out of the view. */
  private leave(): void {
    if (this.actions.docked) this.actions.docked.focusMain();
    else this.close();
  }

  private toggleDock(): void {
    if (this.actions.docked) {
      if (this.actions.undock) this.actions.undock(this.key, this.snapshot());
      else this.note = "Not available here.";
    } else if (this.actions.dock) {
      this.actions.dock(this.key, this.snapshot());
      this.close(true);
    } else this.note = "Docking is not available here.";
  }

  /** A new cursor cell starts without a focused part. */
  private syncPart(): void {
    if (this.partCell !== this.cursor) {
      this.part = undefined;
      this.partCell = this.cursor;
    }
  }

  private current(): Followed | undefined {
    return this.actions.followed().find((f) => notebookKey(f) === this.key);
  }

  private kernelBusy(f: Followed): boolean {
    return f.connection === "connected" && (!!f.notebook.running() || f.notebook.queued() > 0 || this.actions.executionActivity?.(f).running === true);
  }

  private syncConfirmation(): void {
    const f = this.current();
    if (!f || !this.kernelBusy(f) || interruptKey(f) !== this.armed.target) this.armed.target = undefined;
    if (!f || interruptKey(f) !== this.armed.stop) this.armed.stop = undefined;
    if (!f || f.connection !== "connected" || (this.armed.run && this.armed.run.target !== interruptKey(f))) this.armed.run = undefined;
    if (!f || (this.armed.unmark && !f.notebook.lens.selections().some((s) => s.id === this.armed.unmark!.id))) this.armed.unmark = undefined;
  }

  private viewport(): number {
    return Math.max(0, this.tui.terminal.rows - CHROME - this.lastDock - this.lastTransient);
  }

  /** Read-only scrolling content: global listeners leave its keys alone (a filter or a docked prompt takes them). */
  [INPUT_CONTEXT](): "viewer" | "filter" | "editor" {
    return this.messageView ? "viewer" : this.palette ? "filter" : this.help ? (this.helpView.state.typing ? "filter" : "viewer") : this.editors.active || this.dock ? "editor" : this.typing || this.packages.typing ? "filter" : "viewer";
  }

  private cells(f: Followed): Cell[] {
    return this.chainView ? chainCells(f.notebook, this.chainOrder, this.filter) : selectableCells(f.notebook, this.filter, { folded: this.folded, reveal: this.cursor });
  }

  /** Move the cursor to the next/previous selectable cell that passes `want` (wrapping). */
  private step(f: Followed, by: 1 | -1, want: (c: Cell) => boolean = () => true, none = "No such cell."): void {
    const cells = this.cells(f);
    if (!cells.length) return;
    const at = Math.max(0, cells.findIndex((c) => c.id === (this.cursor ?? cells[0]!.id)));
    for (let i = 1; i <= cells.length; i++) {
      const c = cells[((at + by * i) % cells.length + cells.length) % cells.length]!;
      if (want(c)) {
        this.cursor = c.id;
        this.follow = false;
        this.reveal = true;
        return;
      }
    }
    this.note = none;
  }

  private cursorCell(f: Followed): Cell | undefined {
    const cells = this.cells(f);
    return cells.find((c) => c.id === this.cursor) ?? cells[0];
  }

  /** Put the cursor on a cell, opening the fold that hides it. */
  private goTo(f: Followed, id: string): void {
    let head: string | undefined;
    while ((head = foldedCells(f.notebook, this.folded).get(id)) !== undefined) this.folded.delete(head);
    if (this.chainView && !chainCells(f.notebook, this.chainOrder, "").some((c) => c.id === id)) {
      this.chainView = false;
      this.note = "Left the run chain: that cell is not in it.";
    }
    this.filter = "";
    this.mode = "cells";
    this.tables.active = undefined;
    this.cursor = id;
    this.follow = false;
    this.reveal = true;
  }

  private jumpToRunning(): void {
    this.follow = false;
    const f = this.current();
    if (!f) { this.note = "No notebook is followed."; return; }
    if (f.connection !== "connected") { this.note = "The notebook is not connected."; return; }
    const cell = f.notebook.running()?.cell;
    if (!cell) {
      const queued = f.notebook.queued();
      this.note = this.actions.executionActivity?.(f).running
        ? "Background Python has no document cell to jump to."
        : queued > 0 ? `No cell is running yet (${queued} queued).` : "No notebook cell is running.";
      return;
    }
    this.note = undefined;
    this.widgets.active = undefined;
    this.widgets.dragging = undefined;
    this.part = undefined;
    this.partCell = undefined;
    this.focusedBlock = undefined;
    this.scrollToPart = false;
    this.sourceFocus = false;
    this.live.leave();
    this.detailScroll = 0;
    this.goTo(f, cell.id);
  }

  private startRun(f: Followed, cells: Cell[], what: string): void {
    if (!this.actions.run) {
      this.note = "Running cells is not available here.";
      return;
    }
    if (f.connection !== "connected") {
      this.note = "The notebook is not connected.";
      return;
    }
    if (!cells.length) {
      this.note = "Nothing to run.";
      return;
    }
    // Shown as queued at once; marimo's own status replaces it as the run starts.
    const marked = cells.filter((c) => c.status === "idle" && !f.notebook.isMarkdown(c));
    for (const c of marked) c.status = "queued";
    this.note = undefined;
    this.follow = cells.length > 1;
    this.actions.run(f, cells.map((c) => ({ id: c.id, code: c.code }))).then(
      () => { if (!this.closed) this.tui.requestRender(); },
      (e: unknown) => {
        for (const c of marked) if (c.status === "queued") c.status = "idle";
        if (!this.closed) { this.note = `Could not run ${what}: ${message(e)}`; this.tui.requestRender(); }
      },
    );
  }

  private typeFilter(data: string): void {
    const vars = this.mode === "variables";
    // Search navigation does not steal variable-pane control keys.
    const by = matchesKey(data, "down") || (!vars && matchesKey(data, "ctrl+d")) ? 1 : matchesKey(data, "up") || (!vars && matchesKey(data, "ctrl+u")) ? -1 : 0;
    if (by) {
      const f = this.current();
      if (vars) {
        const list = f ? variableList(f.notebook, this.variables.filter, this.variables.sort) : [];
        const at = list.findIndex((v) => v.name === this.variables.cursor);
        this.variables.cursor = list[Math.max(0, Math.min(list.length - 1, at + by))]?.name ?? this.variables.cursor;
        this.reveal = true;
      } else if (f) this.step(f, by as 1 | -1);
      this.tui.requestRender();
      return;
    }
    let text = vars ? this.variables.filter : this.filter;
    // `/` finds: Enter goes to the match under the cursor and shows everything again; Esc goes back.
    if (matchesKey(data, "escape") || matchesKey(data, "enter")) {
      const found = matchesKey(data, "enter");
      this.typing = false;
      if (vars) {
        this.variables.filter = "";
        if (!found) this.variables.cursor = this.findFrom;
      } else {
        this.filter = "";
        const target = found ? this.cursor : this.findFrom;
        const f = this.current();
        if (f && target) this.goTo(f, target);
        else this.cursor = target;
      }
      this.findFrom = undefined;
      this.follow = false;
      this.reveal = true;
      this.tui.requestRender();
      return;
    }
    else if (matchesKey(data, "backspace")) text = text.slice(0, -1);
    else if (!data.startsWith("\x1b") && data >= " ") text += data;
    if (vars) {
      this.variables.filter = text;
      this.variables.cursor = undefined;
    } else {
      this.filter = text;
      this.cursor = undefined;
    }
    this.scroll = 0;
    this.follow = false;
    this.reveal = true;
    this.tui.requestRender();
  }

  private notebookFollowing(): boolean {
    return this.notebookFollowOverride ?? (this.actions.followNotebooks === "always" || ((this.actions.followNotebooks ?? "docked") === "docked" && !!this.actions.docked));
  }

  private target(key: string): Followed | undefined {
    return this.actions.followed().find(f => notebookKey(f) === key && f.connection === "connected" && f.notebook.ready);
  }

  private protectedNotebookTarget(explicit = false): boolean {
    return this.editors.active || !!this.dock || !!this.scratch?.running || !!this.tables.active || !!this.widgets.active || !!this.widgets.dragging || this.live.inspecting || this.live.dragging || !!this.palette || this.help || this.typing || !!this.messageView || this.timing || this.sourceFocus || this.confirming || !!this.actions.docked?.locked?.() || !!(this.armed.target || this.armed.run || this.armed.stop || this.armed.unmark) || (explicit ? this.mode !== "cells" && this.mode !== "variables" : this.commandMode() !== "notebook");
  }

  private syncNotebookTarget(): void {
    const target = this.actions.agentTarget?.();
    if (!target || (this.seenNotebookTarget !== undefined && target.seq <= this.seenNotebookTarget)) return;
    this.seenNotebookTarget = target.seq;
    if (!this.notebookFollowing() || Date.now() - this.lastInput < FOLLOW_GRACE_MS || this.protectedNotebookTarget() || !this.target(target.key)) return;
    if (this.selectNotebook(target.key, "agent")) this.resumeFollow("agent");
  }

  private selectNotebook(key: string, _reason: "manual" | "agent"): boolean {
    if (key === this.key || this.editors.active || this.dock || this.scratch?.running || this.live.dragging) return false;
    this.remember();
    this.live.resetInteraction();
    this.key = key;
    this.armed.clear();
    this.note = undefined;
    this.timing = false;
    this.typing = false;
    this.findFrom = undefined;
    this.help = false;
    this.helpView = new Help();
    this.palette = undefined;
    this.paletteRect = undefined;
    this.messageView = undefined;
    this.messageOverflow = false;
    this.sourceFocus = false;
    this.scratch = undefined;
    this.widgets = new WidgetController(this.host);
    this.tables = new TableController(this.host);
    this.packages.dispose();
    this.packages = new PackagesController(this.host);
    this.part = undefined;
    this.partCell = undefined;
    this.scrollToPart = false;
    this.lastParts = [];
    this.lastRows = [];
    this.lastOutline = [];
    this.lastDetail = [];
    this.lastCellRows.clear();
    this.lastChainId = undefined;
    this.keepRow = undefined;
    this.reveal = false;
    this.diagramBlocks.clear();
    this.diagramRows = (source, options) => this.renderDiagram(source, options);
    this.restoreReading(this.notebookStates.get(key));
    return true;
  }

  private switchNotebook(by: 1 | -1): void {
    const all = this.actions.followed();
    const i = all.findIndex((o) => notebookKey(o) === this.key);
    const next = all[((i + by) % Math.max(1, all.length) + all.length) % Math.max(1, all.length)];
    if (next) this.selectNotebook(notebookKey(next), "manual");
  }

  // --- docked prompts -------------------------------------------------------------------------

  private openDock(spec: DockSpec): void {
    this.dock?.dispose();
    this.dock = new Dock(this.tui, this.theme, spec, this.actions.editorFactory, this.actions.keybindings);
    this.note = undefined;
  }

  private closeDock(): void {
    this.dock?.dispose();
    this.dock = undefined;
    if (!this.scratch?.running) this.scratch = undefined;
  }

  private openAsk(f: Followed): void {
    const ask = this.actions.ask;
    if (!ask) { this.note = "Not available here."; return; }
    const cell = this.cursorCell(f);
    const file = basename(f.attachment.path);
    const busy = this.actions.agentBusy?.() === true;
    this.openDock({
      kind: "ask",
      title: cell ? `Ask the agent about ${cellTitle(f.notebook, cell)} in ${file}` : `Ask the agent about ${file}`,
      hint: `enter send · esc cancel${busy ? " · the agent is working: this goes in as a follow-up" : ""}`,
      submit: (text) => {
        if (!text.trim()) return;
        this.closeDock();
        ask(f, cell, text);
        this.note = "Sent to the agent.";
        this.tui.requestRender();
      },
      cancel: () => { this.closeDock(); this.tui.requestRender(); },
    });
  }

  private openScratch(f: Followed): void {
    const run = this.actions.scratch;
    if (!run) { this.note = "Not available here."; return; }
    if (f.connection !== "connected") { this.note = "The notebook is not connected."; return; }
    const idle = "enter run · esc close";
    this.openDock({
      kind: "scratch",
      title: `Python in ${basename(f.attachment.path)}'s kernel · a scratch cell, nothing is saved`,
      hint: idle,
      submit: (code) => {
        if (!code.trim() || this.scratch?.running) return;
        const dock = this.dock;
        dock?.addToHistory(code);
        dock?.setText("");
        dock?.setHint("running… · esc cancels (marimo interrupts the kernel)");
        const state: ScratchState = { code, lines: [], running: true, started: Date.now(), abort: new AbortController() };
        this.scratch = state;
        run(f, code, (e) => {
          state.lines.push(e);
          if (state.lines.length > 200) state.lines.splice(0, state.lines.length - 200);
          if (!this.closed) this.tui.requestRender();
        }, state.abort.signal).then(
          (r) => { state.result = r; },
          (e: unknown) => { state.error = state.abort.signal.aborted || (e instanceof Error && e.name === "AbortError") ? "cancelled" : message(e); },
        ).finally(() => {
          state.running = false;
          if (this.dock === dock) dock?.setHint(idle);
          if (!this.closed) this.tui.requestRender();
        });
        this.tui.requestRender();
      },
      cancel: () => {
        if (this.scratch?.running) {
          this.scratch.abort.abort();
          this.note = "Cancelled: marimo interrupts the kernel when a scratch run is cancelled.";
        } else this.closeDock();
        this.tui.requestRender();
      },
    });
  }

  private openMark(f: Followed): void {
    const mark = this.actions.mark;
    if (!mark) { this.note = "Not available here."; return; }
    if (!f.notebook.lens.present) { this.note = "No Lens in this notebook (marimo-lens mounts one when it is installed). a asks the agent about this cell instead."; return; }
    if (f.connection !== "connected") { this.note = "The notebook is not connected."; return; }
    const cell = this.cursorCell(f);
    if (!cell) { this.note = "No cell selected."; return; }
    const next = f.notebook.lens.instances()[0]?.nextLabel ?? "S1";
    this.openDock({
      kind: "mark",
      title: `Note for the agent on ${cellTitle(f.notebook, cell)} (Lens ${next})`,
      hint: "enter mark · esc cancel · the note may be empty",
      submit: (note) => {
        this.closeDock();
        this.note = "Marking…";
        mark(f, cell, note.trim()).then(
          (label) => { if (!this.closed) { this.note = `Marked ${label}. a asks the agent to address it.`; this.tui.requestRender(); } },
          (e: unknown) => { if (!this.closed) { this.note = `Lens did not take the mark: ${message(e)}`; this.tui.requestRender(); } },
        );
        this.tui.requestRender();
      },
      cancel: () => { this.closeDock(); this.tui.requestRender(); },
    });
  }

  private openValue(f: Followed, cell: Cell, w: Widget): void {
    const value = widgetValue(f.notebook, w);
    this.openDock({
      kind: "value",
      title: `${oneLine(w.label || w.kind)}: new value`,
      hint: "enter set · esc cancel",
      initial: value === undefined || value === null ? "" : String(value),
      submit: (text) => {
        const typed = typedValue(w, text);
        if ("error" in typed) { this.note = typed.error; this.tui.requestRender(); return; }
        this.closeDock();
        this.actions.setWidget?.(f, cell, w, typed.value);
        this.tui.requestRender();
      },
      cancel: () => { this.closeDock(); this.tui.requestRender(); },
    });
  }

  private openInlineEditor(f: Followed, cell: Cell, kind?: "python" | "markdown"): void {
    this.follow = false;
    this.cursor = cell.id;
    this.mode = "cells";
    this.filter = "";
    this.folded.clear();
    this.widgets.active = undefined;
    this.tables.active = undefined;
    this.live.leave();
    this.setCode(cell.id, true);
    this.sectionCodeOpen.add(cell.id);
    void this.editors.open(f, cell.id, kind).then(() => this.renderReady(), e => { this.note = message(e); this.renderReady(); });
  }

  private copy(text: string): void {
    const terminal = (this.tui as unknown as { terminal?: { write?(d: string): void } }).terminal;
    if (terminal?.write) {
      terminal.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
      this.note = "Copied.";
    } else this.note = "Copying needs a terminal.";
  }

  /** `t`: drive the table of the cursor's cell (or the focused part). */
  private enterTable(f: Followed, cell: Cell | undefined): void {
    this.tables.enter(f, cell, this.part !== undefined ? this.lastParts[this.part] : undefined);
  }

  // --- keys -----------------------------------------------------------------------------------

  /** Enter (or a double click): edit source/Markdown or activate the focused control. */
  private activate(f: Followed): void {
    if (this.mode === "variables") return this.variables.key(f, "\r");
    const c = this.cursorCell(f);
    if (!c) return;
    this.cursor = c.id;
    this.syncPart();
    this.reveal = true;
    const p = this.part !== undefined ? this.lastParts[this.part] : undefined;
    const target = p ? f.notebook.cells.get(p.cell) : undefined;
    if (!p) {
      const interactive = this.lastParts.find(part => part.cell === c.id && (part.kind === "table" || part.kind === "widgets"));
      if (interactive?.kind === "table") { this.enterTable(f, c); return; }
      if (interactive?.kind === "widgets" && interactive.widgetIndices?.length) {
        if (!this.actions.setWidget) this.note = "Widgets cannot be driven here.";
        else if (f.connection !== "connected") this.note = "The notebook is not connected.";
        else this.widgets.active = { cell: c.id, index: interactive.widgetIndices[0]!, sub: 0 };
        return;
      }
    }
    const header = this.lastDetail.find(r => r.part === this.part && r.disclosure);
    if (header) { this.toggleDisclosure(header.disclosure!, header.output); return; }
    if (p && target) {
      switch (p.kind) {
        case "table": this.enterTable(f, target); break;
        case "chart":
          if (!this.live.inspect(p.output ?? target.output)) this.note = "Not a live chart.";
          break;
        case "widgets":
          if (!this.actions.setWidget) this.note = "Widgets cannot be driven here.";
          else if (f.connection !== "connected") this.note = "The notebook is not connected.";
          else this.widgets.active = { cell: target.id, index: p.widgetIndices?.[0] ?? 0, sub: 0 };
          break;
        case "code": this.openInlineEditor(f, target, "python"); break;
        case "markdown": this.openInlineEditor(f, target); break;
        default: this.note = "e jumps to the next failed cell.";
      }
      return;
    }
    this.openInlineEditor(f, c);
  }

  private toggleDisclosure(id: string, output?: CellOutput): void {
    this.disclosures.set(id, !(this.disclosures.get(id) ?? output?.container?.open ?? false));
  }

  private toggleCode(id: string): void {
    if (this.sectionDefaultHidden(id)) {
      if (!this.sectionCodeOpen.delete(id)) this.sectionCodeOpen.add(id);
    } else {
      const flipped = this.section ? this.sectionCodeFolded : this.codeOpen;
      if (!flipped.delete(id)) flipped.add(id);
    }
  }

  /** In section view, markdown and `hide_code` cells start with their code folded (it is opt-in to open). */
  private sectionDefaultHidden(id: string): boolean {
    const nb = this.current()?.notebook;
    const cell = nb?.cells.get(id);
    return this.section && !!cell && (nb!.isMarkdown(cell) || cell.hideCode);
  }

  private codeShown(id: string): boolean {
    if (this.section) return this.sectionDefaultHidden(id) ? this.sectionCodeOpen.has(id) : !this.sectionCodeFolded.has(id);
    const hidden = this.current()?.notebook.cells.get(id)?.hideCode === true;
    return (this.actions.code !== "folded" && !hidden) !== this.codeOpen.has(id);
  }

  private setCode(id: string, open: boolean): void {
    if (this.codeShown(id) !== open) this.toggleCode(id);
  }

  /** The pane under a column and a page row (from the first row under the header); the stacked gap is neither. */
  private paneAt(x: number, line: number): "outline" | "detail" | undefined {
    const { shows, detailLeft, outlineHeight } = this.panes;
    if (shows === "both") return x >= detailLeft ? "detail" : "outline";
    return line < outlineHeight ? "outline" : line >= this.panes.detailTop ? "detail" : undefined;
  }

  /** PgDn and the like: the detail scrolls (the outline follows the cursor). */
  private scrollBy(by: number): void {
    if (this.mode === "cells") this.detailScroll = Math.max(0, this.detailScroll + by);
    else if (this.mode === "packages") this.packages.pane.state.scroll = Math.max(0, this.packages.pane.state.scroll + by);
    else if (this.variables.detail) this.variables.scroll = Math.max(0, this.variables.scroll + by);
    else this.move(by);
  }

  handleInput(data: string): void {
    if (this.closed) return;
    this.lastInput = Date.now();
    this.syncNotebookTarget();
    if (this.confirming) return;
    this.syncConfirmation();
    if (this.ownerInput(data)) return;
    const command = commandFor(this.commandMode(), data);
    if (!command) {
      // Unknown notebook input still cancels a pending two-press action, as before.
      // It must not leave an old destructive confirmation armed for a later key.
      if (this.mode === "cells" && !this.tables.active && !this.widgets.active && !this.live.inspecting) {
        this.armed.clear();
        this.note = undefined;
      }
      this.timing = false;
      this.tui.requestRender();
      return;
    }
    if (this.sharedInput(command, data)) return;
    this.notebookCommand(command, data);
  }

  /** Whatever owns the keyboard (the message, palette, help, editor, dock or a text box) takes the key. */
  private ownerInput(data: string): boolean {
    if (this.messageView) {
      if (!this.messageView.input(data, this.lastPage)) this.messageView = undefined;
      this.tui.requestRender();
      return true;
    }
    if (matchesKey(data, "f8")) {
      const text = this.transientMessage(true);
      if (text) {
        this.messageView = new MessageView({ text, scroll: 0 });
        this.armed.clear();
      }
      this.tui.requestRender();
      return true;
    }
    if (this.palette) {
      const result = this.palette.input(data);
      if (result?.kind === "cancel") this.palette = undefined;
      else if (result?.kind === "execute") this.runPaletteCommand(result.command);
      this.tui.requestRender();
      return true;
    }
    if (this.help) {
      this.help = this.helpView.handleInput(data, this.lastPage);
      this.tui.requestRender();
      return true;
    }
    if (this.editors.active) {
      this.editors.updateCurrent(this.current());
      this.editors.handleInput(data);
      this.tui.requestRender();
      return true;
    }
    if (this.dock) {
      if (this.tui.terminal.rows > 0) this.dock.handleInput(data);
      this.tui.requestRender();
      return true;
    }
    // Text owners bypass the command registry: punctuation must remain literal.
    if (this.typing) { this.typeFilter(data); return true; }
    if (this.mode === "packages" && this.packages.typing) {
      this.packages.key(this.current(), data); this.tui.requestRender(); return true;
    }
    return false;
  }

  /** Keys every mode shares, then the mode that is open (widgets, table, packages, variables). */
  private sharedInput(command: Command, data: string): boolean {
    if (command.id === "notebook-follow") {
      if (isKeyRepeat(data)) return true;
      const following = !this.notebookFollowing();
      this.notebookFollowOverride = following;
      if (!following) this.note = "Pinned to this notebook. J follows the agent between notebooks.";
      else {
        const target = this.actions.agentTarget?.();
        if (target) this.seenNotebookTarget = target.seq;
        const available = target && this.target(target.key);
        if (available && !this.protectedNotebookTarget(true)) this.selectNotebook(target!.key, "agent");
        this.note = `Following the agent between notebooks. J pins this notebook.${available ? "" : " No connected agent target yet."}`;
      }
      this.tui.requestRender();
      return true;
    }
    if (command.id === "palette") {
      this.palette = new Palette(this.commandMode());
      this.tui.requestRender(); return true;
    }
    if (command.id === "help") {
      this.openHelp(); this.tui.requestRender(); return true;
    }
    if (command.id === "diagnostics" || command.id === "output") {
      const current = this.preferences.snapshot();
      if (command.id === "diagnostics") {
        const modes = ["all", "errors", "warnings", "none"] as const;
        this.preferences.update({ diagnostics: modes[(modes.indexOf(current.diagnostics) + 1) % modes.length]! });
      } else this.preferences.update({ showOutput: !current.showOutput });
      // An invisible control must never retain keyboard or mouse ownership.
      const focused = this.part === undefined ? undefined : this.lastParts[this.part];
      const hidesOutput = !this.preferences.snapshot().showOutput && (!!this.widgets.active || !!this.tables.active || this.live.inspecting || (focused && ["printed", "output", "table", "chart", "widgets"].includes(focused.kind)));
      if (hidesOutput || (command.id === "diagnostics" && focused?.kind === "error")) this.focusSource();
      this.tui.requestRender();
      return true;
    }
    if (this.timing) {
      this.timing = false;
      this.tui.requestRender();
      return true;
    }
    if (this.live.inspecting && command.id.startsWith("chart-")) {
      // LiveCharts owns the pointer protocol; registry aliases map to its canonical input.
      const key = command.keys[0]!;
      this.live.key(key === "escape" ? "\x1b" : key === "space" ? " " : key);
      this.tui.requestRender();
      return true;
    }
    if (this.typing) { this.typeFilter(data); return true; }
    const f = this.current();
    if (this.widgets.active) {
      this.widgets.key(f, data);
      this.tui.requestRender();
      return true;
    }
    if (this.tables.active && this.mode === "cells") {
      this.tables.key(f, data);
      this.tui.requestRender();
      return true;
    }
    if (command.id === "dock") {
      this.toggleDock();
      this.tui.requestRender();
      return true;
    }
    if (this.mode === "packages") {
      this.packages.key(f, data);
      this.tui.requestRender();
      return true;
    }
    if (command.id === "packages") {
      this.mode = "packages";
      this.packages.open(f);
      this.tui.requestRender();
      return true;
    }
    if (this.mode === "variables") {
      this.variables.key(f, data);
      this.tui.requestRender();
      return true;
    }
    return false;
  }

  /** The notebook list's own commands. */
  private notebookCommand(command: Command, data: string): void {
    const f = this.current();
    if (matchesKey(data, "escape") && this.filter) {
      this.filter = "";
      this.cursor = undefined;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "escape") && this.chainView) {
      this.chainView = false;
      this.reveal = true;
      this.tui.requestRender();
      return;
    }
    if (this.actions.docked && data === "q") {
      this.close();
      return;
    }
    if (command.id === "leave") {
      this.leave();
      return;
    }
    if (!this.preferences.snapshot().showOutput && ["table", "widget", "chart"].includes(command.id)) {
      this.focusSource();
      this.tui.requestRender();
      return;
    }
    if (command.id === "timing") {
      this.timing = true;
      this.tui.requestRender();
      return;
    }
    if (command.id === "numbers") {
      this.preferences.update({ lineNumbers: !this.preferences.snapshot().lineNumbers });
      this.tui.requestRender();
      return;
    }
    const page = this.viewport();
    // Commands that end with a redraw and need no list navigation.
    if (["code-left", "code-right", "code-reset", "diagram"].includes(command.id)) this.codeViewCommand(command.id);
    else if (command.id === "edit" && f) this.editCommand(f);
    else if (command.id === "fold-code" && f) { const cell = this.cursorCell(f); if (cell) this.toggleCode(cell.id); }
    else if (command.id === "interrupt") this.interruptCommand(f);
    else if (f && (command.id === "run-stale" || command.id === "run-all")) this.runManyCommand(f, command.id === "run-stale" ? "stale" : "all");
    else if (f && command.id === "stop" && this.actions.stopServers && (this.actions.servers?.(f).length ?? 0) > 0) this.stopCommand(f);
    else if (f && command.id === "unmark") this.unmarkCommand(f);
    else { this.listCommand(command, data, f, page); return; }
    this.tui.requestRender();
  }

  /** Scroll the focused code block sideways, or flip a Mermaid diagram to its source. */
  private codeViewCommand(id: string): void {
    const candidates = this.lastDetail.filter(r => r.blockId && (this.part === undefined || r.part === this.part));
    const blockId = candidates.find(r => r.blockId === this.focusedBlock)?.blockId ?? candidates[0]?.blockId;
    if (!blockId) return;
    if (id === "diagram" && this.diagramBlocks.has(blockId)) {
      if (!this.diagramSources.delete(blockId)) this.diagramSources.add(blockId);
      // Markdown caches the adapter identity; change it only when source visibility changes.
      this.diagramRows = (source, options) => this.renderDiagram(source, options);
    } else if (id !== "diagram") {
      const state = this.codeOffsets.get(blockId) ?? { offset: 0 };
      if (id === "code-reset") state.offset = 0;
      else scrollCode(state, id === "code-left" ? -8 : 8, Number.MAX_SAFE_INTEGER);
      this.codeOffsets.set(blockId, state);
    }
  }

  private editCommand(f: Followed): void {
    const cell = this.cursorCell(f);
    if (!cell) return;
    const selected = this.part === undefined ? undefined : this.lastParts[this.part];
    const target = selected ? f.notebook.cells.get(selected.cell) ?? cell : cell;
    this.openInlineEditor(f, target, selected?.kind === "code" ? "python" : undefined);
  }

  /** `x` twice: interrupt the kernel. */
  private interruptCommand(f: Followed | undefined): void {
    const busy = f && this.kernelBusy(f);
    this.armed.run = undefined;
    if (!f || !busy) {
      this.armed.target = undefined;
      this.note = "Nothing is running.";
    } else if (this.armed.target !== interruptKey(f)) {
      this.armed.target = interruptKey(f);
    } else {
      this.armed.target = undefined;
      this.note = "Interrupting…";
      this.actions.interrupt(f).then(
        () => { if (!this.closed) { this.note = "Interrupted."; this.tui.requestRender(); } },
        (e: unknown) => { if (!this.closed) { this.note = `Could not interrupt: ${message(e)}`; this.tui.requestRender(); } },
      );
    }
  }

  /** `R` / `A` twice: run the stale cells, or all of them. */
  private runManyCommand(f: Followed, what: "stale" | "all"): void {
    this.armed.target = undefined;
    if (this.armed.run?.what !== what || this.armed.run.target !== interruptKey(f)) { this.armed.run = { what, target: interruptKey(f) }; return; }
    this.armed.run = undefined;
    const all = f.notebook.ordered().filter((c) => !f.notebook.isMarkdown(c) && !c.disabled);
    const cells = what === "all" ? all : all.filter((c) => c.stale || f.notebook.edited(c));
    this.startRun(f, cells, what === "all" ? `all ${cells.length} cells` : `${cells.length} stale cell${cells.length === 1 ? "" : "s"}`);
  }

  /** `S` twice: stop the marimo server. */
  private stopCommand(f: Followed): void {
    this.armed.target = undefined;
    this.armed.run = undefined;
    if (this.armed.stop !== interruptKey(f)) { this.armed.stop = interruptKey(f); return; }
    this.armed.stop = undefined;
    const n = this.actions.stopServers!(f);
    this.note = n ? `Stopping the marimo server${n === 1 ? "" : "s"}…` : "No server to stop.";
  }

  /** `M` twice: remove the cell's latest Lens selection. */
  private unmarkCommand(f: Followed): void {
    this.armed.target = undefined;
    this.armed.run = undefined;
    this.armed.stop = undefined;
    const unmark = this.actions.unmark;
    const c = this.cursorCell(f);
    const selection = c ? f.notebook.lens.selections().filter((s) => s.cells.includes(c.id)).at(-1) : undefined;
    if (!unmark) this.note = "Not available here.";
    else if (!selection) { this.armed.unmark = undefined; this.note = "No Lens selection on this cell."; }
    else if (this.armed.unmark?.id !== selection.id) {
      this.armed.unmark = { id: selection.id, label: selection.label };
      this.note = `M again removes ${selection.label}`;
    } else {
      this.armed.unmark = undefined;
      const label = selection.label;
      this.note = `Removing ${label}…`;
      unmark(f, selection.id).then(
        () => { if (!this.closed) { this.note = `Removed ${label}.`; this.tui.requestRender(); } },
        (e: unknown) => { if (!this.closed) { this.note = `Could not remove ${label}: ${message(e)}`; this.tui.requestRender(); } },
      );
    }
  }

  /** The commands that move around the notebook or open a tool; any of them disarms a pending confirmation. */
  private listCommand(command: Command, data: string, f: Followed | undefined, page: number): void {
    this.armed.clear();
    this.note = undefined;
    const nb = f?.notebook;
    this.syncPart();
    const id = command.id;
    if (id === "notebook-previous") this.switchNotebook(-1);
    else if (id === "notebook-next") this.switchNotebook(1);
    else if (id === "browser" && f) {
      this.actions.openInBrowser(f);
      this.note = "Opened in the browser.";
    } else if (id === "find") {
      this.typing = true;
      this.findFrom = this.cursor;
      this.filter = "";
    } else if (id === "section") {
      this.section = !this.section;
      sectionMode = this.section;
      this.note = this.section ? "Section view: the whole section." : "Cell view.";
      this.reveal = true;
    } else if (f && nb && id === "fold-section") this.foldSectionCommand(f);
    else if (f && nb && id === "fold-all") this.foldAllCommand(f);
    else if (f && nb && this.filter && (matchesKey(data, "ctrl+k") || matchesKey(data, "ctrl+j"))) this.step(f, matchesKey(data, "ctrl+j") ? 1 : -1);
    else if (f && nb && id === "section-previous") this.step(f, -1, (c) => nb.headings(c).length > 0, "No section here.");
    else if (f && nb && id === "section-next") this.step(f, 1, (c) => nb.headings(c).length > 0, "No section here.");
    else if (id === "part-next" || id === "part-previous") this.partCommand(id === "part-next");
    else if (f && id === "table") this.enterTable(f, this.cursorCell(f));
    else if (f && nb && (id === "change-next" || id === "change-previous")) {
      if (![...nb.agentChanges.keys()].some((cid) => nb.cells.has(cid))) this.note = "The agent has not changed a cell since your last message.";
      else this.step(f, id === "change-next" ? 1 : -1, (c) => nb.agentChanges.has(c.id), "The agent has not changed a cell since your last message.");
    } else if (f && nb && id === "diff") this.diffCommand(f);
    else if (f && nb && id === "revert") this.revertCommand(f);
    else if (f && id === "variables") {
      this.mode = "variables";
      this.scroll = 0;
      this.reveal = true;
    } else if (f && nb && (id === "parent" || id === "child")) this.relativeCommand(f, id);
    else if (f && id === "widget") this.widgetCommand(f);
    else if (f && id === "ask") this.openAsk(f);
    else if (f && id === "scratch") this.openScratch(f);
    else if (f && id === "mark") this.openMark(f);
    else if (f && id === "chart") this.chartCommand(f);
    else if (f && id === "activate") this.activate(f);
    else if (f && id === "run") {
      const c = this.cursorCell(f);
      if (c) this.startRun(f, [c], cellTitle(f.notebook, c));
      else this.note = "No cell selected.";
    } else if (f && id === "error-next") this.step(f, 1, (c) => !!c.error);
    else if (f && id === "error-previous") this.step(f, -1, (c) => !!c.error);
    else if (f && id === "chain") {
      this.chainView = !this.chainView;
      if (!this.cells(f).some((c) => c.id === this.cursor)) this.cursor = undefined;
      this.reveal = true;
      this.note = undefined;
    } else if (id === "chain-order") {
      if (this.chainView && this.cursor !== undefined && this.lastCellRows.has(this.cursor)) this.keepRow = this.lastCellRows.get(this.cursor)! - this.scroll;
      this.chainOrder = this.chainOrder === "file" ? "run" : "file";
      this.note = `${this.chainOrder === "run" ? "Run" : "File"} order.${this.chainView ? "" : " Press @ to show the run chain."}`;
    } else if (id === "follow") {
      this.follow = true;
      this.reveal = true;
    } else if (id === "jump-running") this.jumpToRunning();
    else if (f && id === "down") this.step(f, 1);
    else if (f && id === "up") this.step(f, -1);
    else if (id === "page-up") this.scrollBy(-page);
    else if (id === "page-down") this.scrollBy(page);
    else if (id === "first") {
      this.move(-Infinity);
      this.cursor = f ? this.cells(f)[0]?.id : undefined;
    } else if (id === "last") {
      this.follow = false;
      this.scroll = Number.MAX_SAFE_INTEGER;
      this.cursor = f ? this.cells(f).at(-1)?.id : undefined;
      this.reveal = true;
    }
    this.tui.requestRender();
  }

  /** Tab: fold or unfold the section the cursor is in. */
  private foldSectionCommand(f: Followed): void {
    const nb = f.notebook;
    const c = this.cursorCell(f);
    const cells = nb.ordered();
    const at = c ? cells.findIndex((x) => x.id === c.id) : -1;
    const head = c && nb.headings(c).length ? c : cells.slice(0, Math.max(0, at)).reverse().find((x) => nb.headings(x).length > 0);
    if (!head) { this.note = "No section here."; return; }
    if (!this.folded.delete(head.id)) this.folded.add(head.id);
    this.cursor = head.id;
    this.follow = false;
    this.reveal = true;
  }

  /** Shift+Tab: fold every section, or unfold them all. */
  private foldAllCommand(f: Followed): void {
    const nb = f.notebook;
    if (this.folded.size) this.folded.clear();
    else for (const c of nb.ordered()) if (nb.headings(c).length) this.folded.add(c.id);
    const c = this.cursorCell(f);
    if (c) this.cursor = c.id;
    this.reveal = true;
  }

  /** `n` / `p`: the next or previous part of the cell (error, output, widgets, code). */
  private partCommand(next: boolean): void {
    if (!this.lastParts.length) { this.note = "This cell has one part."; return; }
    const last = this.lastParts.length - 1;
    if (next) this.part = this.part === undefined ? 0 : Math.min(last, this.part + 1);
    else this.part = this.part === undefined ? last : Math.max(0, this.part - 1);
    this.focusedBlock = undefined;
    this.scrollToPart = true;
  }

  /** `d`: the agent's change to the cell as a diff. */
  private diffCommand(f: Followed): void {
    const c = this.cursorCell(f);
    if (!c || !f.notebook.agentChanges.has(c.id)) { this.note = "The agent has not changed this cell since your last message."; return; }
    if (!this.diffs.delete(c.id)) { this.diffs.add(c.id); this.setCode(c.id, true); }
    this.cursor = c.id;
    this.reveal = true;
  }

  /** `<` / `>`: a cell this one uses, or one that uses it. */
  private relativeCommand(f: Followed, id: "parent" | "child"): void {
    const nb = f.notebook;
    const c = this.cursorCell(f);
    const order = nb.order;
    const here = c ? order.indexOf(c.id) : -1;
    const candidates = c ? (id === "parent" ? nb.parents(c.id) : nb.children(c.id)) : [];
    const pick = id === "parent"
      ? [...candidates].reverse().find((cid) => order.indexOf(cid) < here) ?? candidates[0]
      : candidates.find((cid) => order.indexOf(cid) > here) ?? candidates[0];
    if (!pick) this.note = id === "parent" ? "No upstream cell." : "No downstream cell.";
    else this.goTo(f, pick);
  }

  /** `w`: drive the cell's controls. */
  private widgetCommand(f: Followed): void {
    const c = this.cursorCell(f);
    const widgets = c ? this.widgets.cellWidgets(c) : [];
    if (!c || !widgets.length) this.note = "This cell shows no widgets.";
    else if (!this.actions.setWidget) this.note = "Widgets cannot be driven here.";
    else if (f.connection !== "connected") this.note = "The notebook is not connected.";
    else {
      this.widgets.active = { cell: c.id, index: 0, sub: 0 };
      this.cursor = c.id;
      this.follow = false;
      this.reveal = true;
    }
  }

  /** `i`: drive a live chart's pointer from the keyboard. */
  private chartCommand(f: Followed): void {
    const c = this.cursorCell(f);
    const focused = this.part === undefined ? undefined : this.lastParts[this.part];
    const output = focused?.kind === "chart" ? focused.output : outputLeaves(c?.output).find(leaf => leaf.vega || leaf.plotly) ?? c?.output;
    if (c && this.live.inspect(output)) this.note = "";
    else this.note = "Select a cell with a live chart first, then i.";
  }

  private move(by: number): void {
    this.follow = false;
    this.scroll = Math.max(0, by === -Infinity ? 0 : this.scroll + by);
  }

  private focusSource(): void {
    this.widgets.active = undefined;
    this.tables.active = undefined;
    this.widgets.dragging = undefined;
    this.live.leave();
    const f = this.current();
    const cell = f && this.cursorCell(f);
    if (!cell) return;
    this.follow = false;
    this.sectionCodeOpen.add(cell.id);
    // The source part may not exist in the old filtered section render; resolve it after rebuilding.
    this.focusedBlock = `${cell.id}:source`;
    this.setCode(cell.id, true);
    this.sourceFocus = true;
    this.part = undefined;
    this.scrollToPart = true;
  }

  // --- drawing --------------------------------------------------------------------------------

  /** `✗ fit.py  running Model fit · agent: 1 changed`, and flush right when last it ran and where the server is. */
  private header(f: Followed, file: string, inner: number): string {
    const editor = this.editors.state;
    if (editor) return truncateToWidth(`Neovim · ${editor.kind}${editor.kind === "python" && f.notebook.cells.has(editor.cellId) && f.notebook.isMarkdown(f.notebook.cells.get(editor.cellId)!) ? " (Python source)" : ""} · ${editor.saving ? "saving" : editor.dirty ? "unsaved" : "saved"}${editor.conflict !== undefined ? " · conflict" : ""}${editor.unavailable ? ` · ${editor.unavailable}` : ""}`, inner);
    const th = this.theme;
    const nb = f.notebook;
    const native = this.actions.executionActivity?.(f);
    const busy = this.kernelBusy(f);
    const errors = nb.errors().length;
    // What runs, by its title, with the spinner; else the kernel's state.
    const run = nb.running();
    const queued = nb.queued();
    const chain = nb.chain.active() ? nb.chain.current : undefined;
    const chainTotal = chain ? chain.members.filter((id) => { const c = nb.cells.get(id); return c && !nb.isMarkdown(c); }).length : 0;
    const state = run
      ? [th.bold(th.fg("accent", `${spinner(Date.now())} running ${cellTitle(nb, run.cell)}${run.since ? ` ${elapsed(Date.now() - run.since)}` : ""}`)), chain ? th.fg("accent", `step ${chain.steps.size}/${chainTotal}`) : "", queued ? th.fg("accent", `${queued} queued`) : "", errors ? th.fg("error", `${errors} error${errors === 1 ? "" : "s"}`) : "", ...lensParts(f)].filter(Boolean).join(" · ")
      : queued && f.connection === "connected" ? [th.fg("accent", `◌ ${queued} queued`), ...lensParts(f)].join(" · ")
        : [...kernelStateParts(f).filter(part => part !== "idle" || !native?.running), ...lensParts(f)].join(" · ");
    const dot = th.fg("dim", " · ");
    const working = this.actions.agentBusy?.() === true ? `${dot}${th.fg("accent", "agent working")}` : "";
    const following = run && !this.follow ? `${dot}${th.fg("dim", "not following · f")}` : "";
    const servers = this.actions.servers?.(f) ?? [];
    const changes = [...nb.agentChanges.values()];
    const edited = changes.filter((c) => c.kind === "edited" || c.kind === "moved" || c.kind === "renamed").length;
    const created = changes.filter((c) => c.kind === "created").length;
    const removed = changes.filter((c) => c.kind === "deleted").length;
    const agent = changes.length ? `${dot}${th.fg("accent", `agent: ${[edited ? `${edited} changed` : "", created ? `${created} new` : "", removed ? `${removed} removed` : ""].filter(Boolean).join(" · ")}`)}` : "";
    const prefs = this.preferences.snapshot();
    const context = [this.palette ? "palette" : this.help ? "help" : this.commandMode(), this.chainView && this.mode === "cells" ? `chain · ${this.chainOrder} order` : "", this.mode === "variables" ? this.variables.filter : this.mode === "packages" ? this.packages.pane.state.filter : this.filter].filter(Boolean).join(" · ");
    const visibility = [context, prefs.diagnostics !== "all" ? `diagnostics ${prefs.diagnostics === "none" ? "hidden" : prefs.diagnostics}` : "", !prefs.showOutput ? "output hidden" : ""].filter(Boolean).join(" · ");
    const left = `${visibility ? `${th.fg("dim", visibility)}${dot}` : ""}${busy ? `${th.fg("accent", "●")} ` : errors ? `${th.fg("error", "✗")} ` : ""}${th.bold(file)}  ${[state, ...(native?.detail ?? [])].filter(Boolean).join(" · ")}${following}${working}${agent}`;
    const right = th.fg("dim", [this.actions.lastRun?.(f) ?? "", shortWhere(f.attachment.url) ?? "", servers.length ? `server ${servers.join(", ")}` : ""].filter(Boolean).join(" · "));
    const gap = inner - visibleWidth(left) - visibleWidth(right);
    return visibleWidth(right) && gap >= 2 ? `${left}${" ".repeat(gap)}${right}` : left;
  }

  /** A scratch run's result, as lines. */
  private resultLines(output: { mimetype: string; data: string }, inner: number): string[] {
    const th = this.theme;
    if (output.mimetype.startsWith("image/")) return [th.fg("dim", "[image]")];
    if (output.mimetype === "text/html") {
      const summary = summarizeOutput({ channel: "output", mimetype: output.mimetype, data: output.data });
      if (summary?.table) return tableLines(summary.table, inner, th, 8);
      return summary?.text ? summary.text.split("\n") : [];
    }
    return output.data ? output.data.split("\n") : [];
  }

  /** What the scratch run printed and returned, newest last. */
  private scratchLines(inner: number): string[] {
    const s = this.scratch;
    if (!s) return [];
    const th = this.theme;
    const lines = [th.fg("accent", `>>> ${truncate(firstLine(s.code), 200)}`)];
    for (const e of s.lines) lines.push(e.stream === "stderr" ? th.fg("warning", e.text) : e.text);
    if (s.running) lines.push(th.fg("dim", `running ${elapsed(Date.now() - s.started)}`));
    else if (s.error) lines.push(s.error === "cancelled" ? th.fg("dim", "cancelled") : th.fg("error", `✗ ${s.error}`));
    else if (s.result && !s.result.success) lines.push(th.fg("error", "✗ failed (the traceback is above)"));
    else if (s.result?.output) lines.push(...this.resultLines(s.result.output, inner));
    return lines.slice(-SCRATCH_ROWS);
  }

  /** The docked prompt, with a scratch run above it: full frame rows. */
  private dockRows(width: number, maxRows: number): string[] {
    const dock = this.dock;
    if (!dock) {
      this.lastDock = 0;
      return [];
    }
    const th = this.theme;
    if (maxRows <= 0) return [];
    // Allocate the focused input/cursor before decoration, previews or notebook body.
    const rendered = dock.render(bodyWidth(width), Number.MAX_SAFE_INTEGER);
    const input = rendered.slice(1, -1);
    const cursor = Math.max(0, input.findIndex(line => line.includes(CURSOR_MARKER)));
    const budget = Math.min(maxRows, Math.max(4, Math.floor(this.tui.terminal.rows / 2)));
    const decoration = Math.min(3, budget - 1);
    const room = Math.max(1, budget - decoration);
    const start = Math.max(0, Math.min(cursor, input.length - room));
    const out = input.slice(start, start + room);
    if (decoration >= 1) out.unshift(rendered[0]!);
    if (decoration >= 2) out.push(rendered.at(-1)!);
    const spare = budget - decoration - Math.min(input.length, room);
    if (dock.kind === "scratch" && this.scratch && spare > 0) out.unshift(...this.scratchLines(bodyWidth(width)).slice(-spare));
    const framed = out.map(line => frameRow(line, width, th));
    return framed;
  }

  /** Scroll so row `at` shows when asked to, within the rows there are. */
  private place(length: number, at: number | undefined, page: number): void {
    const max = Math.max(0, length - page);
    if (this.reveal && at !== undefined) {
      if (this.scroll === Number.MAX_SAFE_INTEGER) this.scroll = max;
      if (at < this.scroll) this.scroll = at;
      else if (at >= this.scroll + page) this.scroll = at - page + 1;
    }
    this.scroll = Math.max(0, Math.min(this.scroll, max));
    this.reveal = false;
  }

  private whereText(f: Followed): string {
    const servers = this.actions.servers?.(f) ?? [];
    return [f.attachment.path, f.attachment.url, servers.length ? `server ${servers.join(", ")}` : ""].filter(Boolean).join(" · ");
  }

  render(width: number): string[] {
    this.paletteRect = undefined;
    if (width < 8) return [];
    if (this.palette && !this.messageView) this.paletteRect = paletteBounds(width, this.tui.terminal.rows);
    const base = this.renderBase(width);
    const rect = this.paletteRect;
    const out = this.palette && rect
      ? compositePalette(base, this.palette.render(rect.width, rect.height, this.theme, this.focused), rect, width)
      : base;
    // The images this frame draws stay when the painter wipes the transcript's from under the view.
    const ids = new Set<number>();
    for (const line of out) if (line.includes("\x1b_G")) for (const m of line.matchAll(/\x1b_G([^;\x1b]*)/gu)) {
      const id = /(?:^|,)i=(\d+)(?:,|$)/u.exec(m[1]!)?.[1];
      if (id !== undefined) ids.add(Number(id));
    }
    if (!this.actions.docked) Painter.for(this.tui)?.setViewImages(ids);
    return out;
  }

  private renderBase(width: number): string[] {
    this.syncNotebookTarget();
    const th = this.theme;
    const inner = bodyWidth(width);
    const row = (s: string) => frameRow(s, width, th);
    const fit = (text: string, w: number) => truncateToWidth(text, Math.max(1, w), "…", true);
    this.syncConfirmation();
    const f = this.current();
    this.editors.updateCurrent(f);
    const file = basename(f?.attachment.path ?? notebookPath(this.key));
    const target = this.actions.agentTarget?.();
    const agent = target && target.key !== this.key ? this.target(target.key) : undefined;
    const hint = this.actions.followed().length > 1 ? ` · ${this.notebookFollowing() ? "agent notebooks · J pin" : "pinned · J follow"}${agent ? ` · agent ${basename(agent.attachment.path)}${shortWhere(agent.attachment.url) ?? ""}` : ""}` : "";
    const out = [this.actions.docked ? dockedBanner(file, width, th, this.actions.docked.focused(), hint) : banner(`Notebook ${file}${hint}`, width, th)];
    if (!f && this.dock) this.closeDock();
    if (!f) this.widgets.active = undefined;
    else if (this.widgets.active) this.widgets.driven(f);
    const height = Math.max(0, this.tui.terminal.rows);
    const dock = this.messageView ? [] : this.dockRows(width, height <= CHROME ? height : height - CHROME);
    this.lastDock = dock.length;
    const transient = this.messageView ? undefined : this.transientMessage();
    const transientRows = messagePreview(transient, inner, Math.max(0, height - CHROME - dock.length));
    this.messageOverflow = !!transient && wrapTextWithAnsi(clean(transient), inner).length > transientRows.length;
    this.lastTransient = transientRows.length;
    if (this.help && !this.messageView && height < CHROME) return this.helpView.render(inner, height, th).map(row);
    if (height < CHROME || (height === CHROME && dock.length)) {
      if (this.messageView) {
        this.lastPage = height;
        return this.messageView.render(inner, height).map(row);
      }
      this.lastPage = 0;
      this.lastRows = []; this.lastDetail = []; this.lastOutline = [];
      if (dock.length) return dock;
      const compact = height === 1 ? [row(this.footer(f, inner))] : [row(file), ...transientRows.map(row)];
      if (height > 1) compact.push(row(this.footer(f, inner)));
      return compact.slice(0, height);
    }
    if (this.help && !this.messageView) {
      const rows = this.helpView.render(inner, height - 1, th);
      this.lastPage = height - 1;
      this.lastRows = rows.map(text => ({ text }));
      this.lastOutline = [];
      this.lastDetail = [];
      return [...out, ...rows.map(row)];
    }
    const page = this.viewport();
    this.lastPage = page;
    if (this.messageView) {
      out.push(row(`${file} · message`));
      const rows = this.messageView.render(inner, page);
      for (let i = 0; i < page; i++) out.push(row(rows[i] ?? ""));
    } else if (!f) {
      out.push(row(`${th.bold(file)}  ${th.fg("dim", "No longer followed.")}`));
      const recovery = this.editors.active ? this.editors.render(inner, page) : [];
      for (let i = 0; i < page; i++) out.push(row(recovery[i] ?? ""));
      this.lastRows = [];
      this.lastOutline = [];
      this.lastDetail = [];
    } else if (this.timing) {
      out.push(row(this.header(f, file, inner)));
      const cell = this.cursorCell(f);
      const exact = (at: number | undefined) => at === undefined ? "unknown" : new Intl.DateTimeFormat("en-US", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23", timeZoneName: "longOffset" }).format(at);
      const rows = cell ? ["Exact timing · local timezone", cellTitle(f.notebook, cell), `Start: ${exact(cell.status === "running" ? cell.runningSince : cell.lastRunStartedAt)}`, `End: ${cell.status === "running" ? "running" : exact(cell.lastRunEndedAt)}`, `Duration: ${cell.status === "running" && cell.runningSince !== undefined ? `${duration(Date.now() - cell.runningSince)} (running)` : cell.lastRunMs !== undefined ? duration(cell.lastRunMs) : "unknown"}`, "T / Esc closes"] : ["No selected cell"];
      this.lastRows = rows.map(text => ({ text }));
      for (let i = 0; i < page; i++) out.push(row(rows[i] ?? ""));
    } else if (this.mode === "packages") {
      out.push(row(this.header(f, file, inner)));
      if (this.packages.needsOpen(f)) this.packages.open(f);
      const rows = this.packages.pane.rows(f.notebook.environment, inner);
      this.packages.pane.state.scroll = Math.min(this.packages.pane.state.scroll, Math.max(0, rows.length - page));
      this.lastRows = rows;
      for (let i = 0; i < page; i++) out.push(row(rows[this.packages.pane.state.scroll + i]?.text ?? ""));
    } else if (this.mode === "variables") {
      out.push(row(this.header(f, file, inner)));
      const nb = f.notebook;
      const list = variableList(nb, this.variables.filter, this.variables.sort);
      if (!this.variables.cursor || !list.some((v) => v.name === this.variables.cursor)) this.variables.cursor = list[0]?.name;
      let built = variableRows(list, nb, th, this.variables.cursor, inner, this.variables.filter);
      const at = this.variables.cursor !== undefined ? built.index.get(this.variables.cursor) : undefined;
      this.place(built.rows.length, at, page);
      // Scrolled away from the cursor: it moves to the nearest variable on screen.
      if (at !== undefined && (at < this.scroll || at >= this.scroll + page)) {
        const pick = list[at < this.scroll ? this.scroll : Math.min(list.length - 1, this.scroll + page - 1)];
        if (pick) {
          this.variables.cursor = pick.name;
          built = variableRows(list, nb, th, this.variables.cursor, inner, this.variables.filter);
        }
      }
      if (this.variables.detail && list.length) {
        const selected = list.find(v => v.name === this.variables.cursor)!;
        const detail = variableDetailRows(selected, nb, inner);
        this.variables.scroll = Math.min(this.variables.scroll, Math.max(0, detail.length - page));
        this.lastRows = detail;
        for (let i = 0; i < page; i++) out.push(row(detail[this.variables.scroll + i]?.text ?? ""));
      } else {
        this.lastRows = built.rows;
        for (let i = 0; i < page; i++) out.push(row(built.rows[this.scroll + i]?.text ?? ""));
      }
    } else {
      out.push(row(this.header(f, file, inner)));
      const nb = f.notebook;
      const chain = nb.chain.current;
      const agentBusy = this.actions.agentBusy?.() === true;
      if (agentBusy && !this.agentWasBusy) this.resumeFollow("agent");
      this.agentWasBusy = agentBusy;
      if (chain && nb.chain.active() && chain.id !== this.lastChainId) {
        this.lastChainId = chain.id;
        this.resumeFollow(agentBusy ? "agent" : "always");
        if (this.actions.chainFollow === "wave" && this.follow) this.chainView = true;
      }
      const cells = this.cells(f);
      const running = nb.running();
      if (this.editors.active) {
        this.follow = false;
        if (this.editors.owns(f) && this.editors.state && nb.cells.has(this.editors.state.cellId)) this.cursor = this.editors.state.cellId;
      }
      // Following: the cursor stays on the running cell, or on the fold that hides it.
      if (this.follow && running) {
        const head = this.filter || this.chainView ? undefined : foldedCells(nb, this.folded).get(running.cell.id);
        const target = head ?? running.cell.id;
        if (cells.some((c) => c.id === target)) this.cursor = target;
      }
      if (!this.cursor || !cells.some((c) => c.id === this.cursor)) this.cursor = cells[0]?.id;
      // The outline and the detail side by side; narrower, a few outline rows around the cursor above the detail.
      const split = width >= SPLIT_MIN;
      const lw = split ? outlineWidth(width) : inner;
      const dw = split ? inner - lw - SEPARATOR_WIDTH : inner;
      const shows = split ? "both" : "stacked";
      // Transient messages may leave only a row or two: omit the stacked outline,
      // rather than giving the detail a negative rectangle or pushing the footer offscreen.
      const oh = split ? page : page < 3 ? 0 : stackedOutlineRows(page);
      const detailTop = split || !oh ? 0 : oh + 1;
      const dh = split ? page : page - detailTop;
      this.panes = { lw, detailLeft: split ? CONTENT_LEFT + lw + SEPARATOR_WIDTH : CONTENT_LEFT, detailTop, outlineHeight: oh, shows };
      const outline = (): ReturnType<typeof outlineRows> => outlineRows(nb, th as PaneTheme, Date.now(), { cursor: this.cursor, folded: this.folded, filter: this.filter, width: lw, chain: this.chainView ? { order: this.chainOrder } : undefined });
      let built = outline();
      const at = this.cursor !== undefined ? built.cellRows.get(this.cursor) : undefined;
      if (!split) {
        // Stacked: the cursor's neighbours, the cursor in the middle.
        const centre = this.follow && running && built.running !== undefined ? built.running : at;
        if (centre !== undefined) this.scroll = Math.max(0, Math.min(centre - Math.floor((oh - 1) / 2), built.rows.length - oh));
        this.reveal = false;
        this.keepRow = undefined;
      } else if (this.keepRow !== undefined && at !== undefined) {
        this.scroll = Math.max(0, Math.min(at - this.keepRow, built.rows.length - page));
        this.keepRow = undefined;
        this.reveal = false;
      } else if (this.follow && running && built.running !== undefined) {
        this.scroll = Math.min(Math.max(0, built.rows.length - page), Math.max(0, built.running - Math.floor(page / 3)));
        this.reveal = false;
      } else this.place(built.rows.length, at, page);
      // Scrolled away from the cursor: it moves to the nearest cell on screen.
      if (split && at !== undefined && !this.follow && !this.widgets.active && !this.editors.active && (at < this.scroll || at >= this.scroll + page)) {
        const visible = cells.filter((c) => { const r = built.cellRows.get(c.id); return r !== undefined && r >= this.scroll && r < this.scroll + page; });
        const pick = at < this.scroll ? visible[0] : visible.at(-1);
        if (pick) {
          this.cursor = pick.id;
          built = outline();
        }
      }
      this.lastOutline = built.rows;
      this.lastCellRows = built.cellRows;
      // The detail: the cursor's cell (or its section), at its own scroll.
      this.live.beginFrame();
      const cell = cells.find((c) => c.id === this.cursor);
      let detail: Row[] = [];
      if (cell) {
        this.syncPart();
        // A table the view drives: its page, cursor and selection; a cell that needs its rows asks for them once.
        const tableSource = (c: Cell, output?: CellOutput) => {
          const t = this.tables.sessionFor(f, c, output);
          if (!t) return undefined;
          const s = t.session;
          if (c.id === cell.id && s.needsFetch() && this.actions.table) void s.refresh(f, this.actions.table);
          const focused = this.tables.active?.cell === c.id && this.tables.active.objectId === t.data.objectId;
          const picked = s.selection(nb);
          const cells = new Set<string>();
          const rows = new Set<string>();
          for (const v of picked) {
            if (typeof v === "object" && v !== null) cells.add(`${String((v as { rowId?: unknown }).rowId)}\0${String((v as { columnName?: unknown }).columnName)}`);
            else rows.add(String(v));
          }
          const status = [s.query ? `search "${s.query}"` : "", s.filters.length ? `${s.filters.length} filter${s.filters.length === 1 ? "" : "s"}` : "", picked.length ? `${picked.length} selected` : "", s.loading ? "loading…" : "", s.error ?? ""].filter(Boolean).join(" · ");
          const sorted = s.sort.map((x) => `sorted ${x.by}`).join(", ");
          const note = [sorted, s.filters.length || s.query ? "filtered" : ""].filter(Boolean).join(" · ");
          return {
            data: t.data,
            ...(note ? { note } : {}),
            render: {
              focused, cursorRow: s.row, cursorCol: s.col, colOffset: s.colOffset, selected: rows, selectedCells: cells, sort: s.sort,
              ...(s.summariesOn && s.summaries ? { summaries: s.summaries } : {}),
              ...(status ? { status } : {}),
              rowIdOf: (i: number) => s.rowId(i), firstRow: s.page * s.pageSize,
              ...(t.data.totalRows !== undefined ? { totalRows: t.data.totalRows } : {}),
            },
          };
        };
        const tableCard = (c: Cell, output?: CellOutput): string[] | undefined => {
          const t = this.tables.sessionFor(f, c, output);
          const card = t?.session.card;
          if (!t || !card || this.tables.active?.cell !== c.id || this.tables.active.objectId !== t.data.objectId) return undefined;
          const lines = card.kind === "row"
            ? rowCard(t.data, card.index, dw, th as PaneTheme, t.session.page * t.session.pageSize + card.index)
            : columnCard(t.data, card.column, t.session.summaries, card.top, dw, th as PaneTheme);
          return lines;
        };
        const d = detailRows(nb, th, Date.now(), {
          cell, width: dw, codeOpen: this.codeShown(cell.id), diff: this.diffs.has(cell.id), section: this.section,
          sectionCodeOpen: this.sectionCodeOpen,
          sectionCodeFolded: this.sectionCodeFolded,
          syntax: this.actions.syntax, theme: this.theme as SyntaxTheme,
          diagnostics: this.preferences.snapshot().diagnostics,
          showOutput: this.preferences.snapshot().showOutput,
          lineNumbers: this.preferences.snapshot().lineNumbers,
          tabstop: this.preferences.snapshot().editor.options.tabstop,
          codeOffsets: this.codeOffsets,
          onReady: this.renderReady,
          diagramRows: this.diagramRows,
          disclosureOpen: (id: string, initial: boolean) => this.disclosures.get(id) ?? initial,
          table: tableSource, tableCard, partFocus: this.part,
          ...(this.editors.owns(f) && this.editors.state ? { inlineEditor: {
            cellId: this.editors.state.cellId, kind: this.editors.state.kind,
            rows: (width: number, _row: number) => this.editors.render(width, Math.max(1, this.section ? Math.min(dh - 1, Math.max(4, Math.floor(dh * 0.6))) : dh - 1)).map((text, editorRow) => ({ text, editorRow })),
          } } : {}),
          ...(this.widgets.active ? { widgetFocus: this.widgets.active } : {}),
          imageRows: dh - 1, vega: this.vega, plotly: this.plotly,
          ...(this.actions.liveCharts === false ? {} : { live: this.live }),
          onVega: this.renderReady,
        });
        detail = d.rows;
        this.lastParts = d.parts;
        if (this.sourceFocus) {
          const index = d.parts.findIndex(p => p.cell === cell.id && p.kind === "code");
          if (index >= 0) this.part = index;
          this.sourceFocus = false;
        }
        for (const r of detail) if (r.blockId && !this.codeOffsets.has(r.blockId)) this.codeOffsets.set(r.blockId, { offset: 0 });
        if (this.part !== undefined && this.part >= d.parts.length) this.part = d.parts.length ? d.parts.length - 1 : undefined;
        const key = `${cell.id}\0${this.section}`;
        if (key !== this.detailKey) {
          this.detailKey = key;
          this.detailScroll = this.section && d.focusRow !== undefined ? Math.max(0, d.focusRow - 2) : 0;
        }
        if (this.scrollToPart) {
          const at = this.part !== undefined ? d.parts[this.part] : undefined;
          if (at) this.detailScroll = Math.max(0, at.row - 1);
          this.scrollToPart = false;
        }
        const focused = this.widgets.active ? d.widgetRows.get(`${this.widgets.active.cell}\0${this.widgets.active.index}`) : undefined;
        if (focused !== undefined) {
          if (focused < this.detailScroll) this.detailScroll = focused;
          else if (focused >= this.detailScroll + dh) this.detailScroll = focused - dh + 1;
        }
        if (this.editors.active) {
          const first = detail.findIndex(r => r.editorRow === 0);
          if (first >= 0) this.detailScroll = Math.max(0, first - 1);
          else {
            detail = [...this.editors.render(dw, Math.max(1, dh)).map((text, editorRow) => ({ text, editorRow })), ...detail];
            this.detailScroll = 0;
          }
        }
        this.detailScroll = Math.max(0, Math.min(this.detailScroll, Math.max(0, detail.length - dh)));
      }
      if (!cell && this.editors.active) {
        detail = this.editors.render(dw, Math.max(1, dh)).map((text, editorRow) => ({ text, editorRow }));
        this.detailScroll = 0;
      }
      if (cell && this.tables.active?.cell === cell.id) {
        const active = this.tables.sessionFor(f, cell, this.tables.active.objectId);
        if (active) {
          const s = active.session;
          const picked = s.selection(nb);
          const selected = new Set<string>();
          const selectedCells = new Set<string>();
          for (const v of picked) {
            if (typeof v === "object" && v !== null) selectedCells.add(`${String((v as { rowId?: unknown }).rowId)}\0${String((v as { columnName?: unknown }).columnName)}`);
            else selected.add(String(v));
          }
          if (s.card) {
            const lines = s.card.kind === "row"
              ? rowCard(active.data, s.card.index, dw, th as PaneTheme, s.page * s.pageSize + s.card.index)
              : columnCard(active.data, s.card.column, s.summaries, s.card.top, dw, th as PaneTheme);
            this.tables.cardScroll = Math.min(this.tables.cardScroll, Math.max(0, lines.length - dh));
            detail = lines.slice(this.tables.cardScroll, this.tables.cardScroll + dh).map(text => ({ text }));
          } else {
            s.ensureVisible(Math.max(1, dw - 1));
            const grid = tableViewport(active.data, dw, dh, th as PaneTheme, {
              focused: true, cursorRow: s.row, cursorCol: s.col, colOffset: s.colOffset,
              columnWidths: s.columnWidths, selected, selectedCells, selectedCount: picked.length,
              sort: s.sort, query: s.query, filterColumns: s.filters.map(filter => filter.column_id),
              loading: s.loading, ...(s.error ? { error: s.error } : {}),
              ...(s.summariesOn && s.summaries ? { summaries: s.summaries } : {}),
              rowIdOf: i => s.rowId(i), firstRow: s.page * s.pageSize,
              ...(active.data.totalRows !== undefined ? { totalRows: active.data.totalRows } : {}),
            }, s.rowOffset);
            s.rowOffset = grid.rowOffset;
            detail = grid.lines.map((text, index): Row => ({
              text,
              ...(grid.rowAt[index] !== undefined ? { tableRow: grid.rowAt[index] } : {}),
              ...(grid.headerRow === index ? { tableHeader: true } : {}),
              ...(grid.rowAt[index] !== undefined || grid.headerRow === index ? { tableColumns: grid.layout.columns } : {}),
              tableObjectId: this.tables.active!.objectId,
            }));
          }
          this.detailScroll = 0;
        }
      }
      this.lastDetail = detail;
      // Raw image lines cannot be composited, even beside the modal. Hide whole blocks sharing its rows.
      const covered = (i: number): boolean => {
        const image = detail[i]?.image;
        const rect = this.paletteRect;
        if (!image || !rect) return false;
        const top = ROWS_TOP + detailTop + i - image.index - this.detailScroll;
        return top < rect.top + rect.height && top + image.height > rect.top;
      };
      // An image draws only when its whole block is on screen; otherwise a note stands in for it.
      const visible = (i: number): boolean => {
        const r = detail[i];
        if (!r?.image) return true;
        const start = i - r.image.index;
        return !covered(i) && start >= this.detailScroll && start + r.image.height <= this.detailScroll + dh;
      };
      const detailText = (i: number): string => {
        const r = detail[i];
        if (!r?.image || visible(i)) return r?.text ?? "";
        if (covered(i)) return r.image.index === 0 || i === this.detailScroll ? th.fg("dim", "[image hidden by command palette]") : "";
        return r.image.index === 0 || i === this.detailScroll ? r.image.alt : r.text;
      };
      for (let i = 0; i < page; i++) {
        const left = i < oh ? built.rows[this.scroll + i]?.text ?? (this.filter && !cells.length && i === 0 ? th.fg("dim", `No cell matches "${this.filter}".`) : "") : "";
        if (!split && oh > 0 && i === oh) { out.push(row("")); continue; }
        if (!split && i < oh) { out.push(row(left)); continue; }
        const di = this.detailScroll + i - detailTop;
        const r = detail[di];
        if (r?.image?.live && r.image.index === 0 && visible(di)) this.live.rects.push({ top: out.length, left: this.panes.detailLeft, geometry: r.image.live.geometry, output: r.image.live.output });
        out.push(row(split ? `${fit(left, lw)}${" ".repeat(SEPARATOR_WIDTH)}${fit(detailText(di), dw)}` : detailText(di)));
      }
      this.live.endFrame();
    }
    out.push(...dock);
    out.push(...transientRows.map(text => row(th.fg("warning", text))));
    out.push(row(this.footer(f, inner)));
    return out;
  }

  /** `u`: put the agent's code back (or delete the cell it made), after saying what reruns downstream. */
  private revertCommand(f: Followed): void {
    const nb = f.notebook;
    const sourceKey = notebookKey(f);
    const ownsView = () => !this.closed && this.current()?.notebook === nb;
    const c = this.cursorCell(f);
    const change = c ? nb.agentChanges.get(c.id) : undefined;
    if (!c || !change || change.kind === "deleted") { this.note = "The agent has not changed this cell since your last message."; return; }
    if (change.kind === "moved" || change.kind === "renamed") { this.note = "Only code changes can be reverted here."; return; }
    if (this.editors.active) { this.note = "Close the editor first."; return; }
    const title = cellTitle(nb, c);
    const created = change.kind === "created";
    if (created ? !this.actions.deleteCell : !this.actions.saveCell) { this.note = "Not available here."; return; }
    const down = nb.descendants(c.id).filter((id) => { const d = nb.cells.get(id); return d && !nb.isMarkdown(d); });
    const names = down.slice(0, 5).map((id) => cellTitle(nb, nb.cells.get(id)!));
    const affects = down.length ? `\nRunning it affects ${down.length} downstream cell${down.length === 1 ? "" : "s"}: ${names.join(", ")}${down.length > 5 ? ` +${down.length - 5}` : ""}` : "";
    const expected = c.code;
    const choices = created ? ["Cancel", "Delete cell"] : ["Cancel", "Revert", "Revert and run"];
    const question = created ? `Delete ${title}, which the agent created?${affects}` : `Revert ${title} to its code before the agent's change?${affects}`;
    void this.confirm(question, choices).then(async (choice) => {
      if (!choice || choice === "Cancel" || this.closed) return;
      try {
        if (created) {
          await this.actions.deleteCell!(f, c.id, expected);
          if (ownsView()) this.note = `Deleted ${title}.`;
        } else {
          const receipt = await this.actions.saveCell!(f, c.id, change.before, expected);
          nb.clearAgentChange(c.id);
          const cached = this.notebookStates.get(sourceKey);
          if (cached) cached.diffs = cached.diffs.filter(id => id !== c.id);
          if (ownsView()) this.diffs.delete(c.id);
          if (choice === "Revert and run" && this.actions.runSavedCell) {
            await this.actions.runSavedCell(f, c.id, receipt.canonicalCode);
            if (ownsView()) this.note = `Reverted ${title} and started it.`;
          } else if (ownsView()) this.note = `Reverted ${title}.`;
        }
      } catch (e) {
        if (ownsView()) this.note = `Could not ${created ? "delete" : "revert"} ${title}: ${message(e)}`;
      }
      if (ownsView()) this.renderReady();
    }).catch((e) => { if (ownsView()) { this.note = message(e); this.renderReady(); } });
  }

  private async confirm(question: string, choices: readonly string[]): Promise<string | undefined> {
    this.confirming = true;
    try { return await this.actions.confirm?.(question, choices); }
    finally { this.confirming = false; }
  }

  /** Following resumes at a boundary (the agent starts a turn, a run starts) unless you are busy in the view. */
  private resumeFollow(trigger: "agent" | "always"): void {
    const mode = this.actions.autoFollow ?? "agent";
    if (this.follow || mode === "manual" || (mode === "agent" && trigger !== "agent")) return;
    if (Date.now() - this.lastInput < FOLLOW_GRACE_MS) return;
    if (this.commandMode() !== "notebook" || this.palette || this.help || this.typing || this.sourceFocus || this.messageView) return;
    this.follow = true;
  }

  private commandMode(): CommandMode {
    return this.editors.active ? "editor" : this.tables.active ? "table" : this.widgets.active ? "widget" : this.live?.inspecting ? "chart" : this.mode === "cells" ? "notebook" : this.mode;
  }

  private openHelp(): void {
    this.helpView.open(this.commandMode());
    this.help = true;
    this.note = undefined;
  }

  /** Dispatch exactly the selected registry command through its existing key and safety gates. */
  private runPaletteCommand(command: Command): void {
    const mode = this.commandMode();
    this.palette = undefined;
    const input = paletteInput(command, mode);
    if (!input) {
      this.note = "Command unavailable in this view.";
      return;
    }
    this.handleInput(input);
  }

  private transientMessage(includeHidden = false): string | undefined {
    if (this.help && !includeHidden) return undefined;
    if (this.armed.run) return `${commandKey(this.armed.run.what === "all" ? "run-all" : "run-stale")} again to run ${this.armed.run.what} cells`;
    if (this.armed.target) return `${commandKey("interrupt")} again to interrupt`;
    if (this.armed.stop) return `${commandKey("stop")} again to stop the server`;
    return this.note;
  }

  private footer(f: Followed | undefined, inner: number): string {
    if (this.messageView) {
      const tokens = ["Esc/F8 back", "j/k scroll", `${this.messageView.state.scroll + 1}`];
      const kept: string[] = [];
      for (const token of tokens) if (visibleWidth([...kept, token].join(" · ")) <= inner) kept.push(token);
      return this.theme.fg("dim", kept.join(" · "));
    }
    if (this.messageOverflow && !this.lastTransient) return this.theme.fg("dim", inner >= 10 ? "F8 message" : inner >= 2 ? "F8" : "");
    // Dock owns its focused prompt hints; never replace those with a key inventory.
    if (this.dock) return this.theme.fg("dim", "esc closes the prompt");
    const mode = this.commandMode();
    if (this.help) return ""; // Help owns its own footer.
    const focused = this.part === undefined ? undefined : this.lastParts[this.part];
    const cell = f ? this.cursorCell(f) : undefined;
    const contextual = focused?.kind ?? (cell && this.widgets.cellWidgets(cell).length ? "widgets" : cell?.output?.table ? "table" : this.live.rects.length ? "chart" : undefined);
    const busy = !!f && this.kernelBusy(f);
    const primary = mode === "editor" ? "editor-f2" : mode === "table" ? "table-row" : mode === "widget" ? "widget-type" : mode === "chart" ? "chart-drag" : mode === "variables" ? "var-detail" : mode === "packages" ? "pkg-detail" : contextual === "table" ? "table" : contextual === "widgets" ? "widget" : contextual === "chart" ? "chart" : this.actions.run && cell && f && !f.notebook.isMarkdown(cell) ? busy ? "interrupt" : "run" : "activate";
    const cells = f ? this.cells(f) : [];
    const at = cells.findIndex(cell => cell.id === this.cursor);
    const position = mode === "notebook" && at >= 0 ? `${at + 1}/${cells.length}` : undefined;
    if (mode === "widget" && f) {
      const w = this.widgets.driven(f)?.widgets[this.widgets.active?.index ?? 0];
      const action = w?.kind === "range-slider" ? "Space handle" : w?.kind === "button" ? "Space press" : w?.kind === "checkbox" || w?.kind === "switch" ? "Space toggle" : "Enter value";
      const tokens = ["Tab next", "←/→ adjust", action, "Esc done"];
      const kept: string[] = [];
      for (const token of tokens) if (visibleWidth([...kept, token].join(" · ")) <= inner) kept.push(token);
      return this.theme.fg("dim", kept.join(" · "));
    }
    return this.theme.fg("dim", footerTokens(inner, primary, {
      mode, position, section: mode === "notebook" ? this.section : undefined,
      preferences: this.preferences.snapshot(),
    }));
  }

  /** A theme change or resize: the terminal may have dropped image data with the redraw, so live charts upload their frames again. */
  invalidate(): void {
    this.actions.syntax?.invalidate();
    this.live.refresh();
  }

  /** Actual close negotiates; a dock transfer only detaches this view. */
  async requestClose(): Promise<boolean> {
    try { return await this.editors.close(); }
    catch (error) { this.note = message(error); this.renderReady(); return false; }
  }

  private close(transfer = false): void {
    if (this.closed) return;
    const finish = () => { this.dispose(); this.done(); };
    if (transfer || !this.editors.active) finish();
    else void this.requestClose().then(ok => { if (ok) finish(); });
  }

  /** A live chart takes the mouse over it; elsewhere the wheel scrolls the pane under it, a click selects, a double click opens the code. */
  /** The widget under the pointer in the detail, and the column inside its line (after the bar and its glyph). */
  private widgetAt(event: TuiMouseEvent): { f: Followed; cell: Cell; w: Widget; index: number; col: number } | undefined {
    const f = this.current();
    const line = event.y - ROWS_TOP;
    if (!f || this.mode !== "cells" || this.paneAt(event.x, line) !== "detail") return undefined;
    const r = this.lastDetail[this.detailScroll + line - this.panes.detailTop];
    if (!r?.widget) return undefined;
    const cell = f.notebook.cells.get(r.widget.cell);
    const w = cell && this.widgets.cellWidgets(cell)[r.widget.index];
    return cell && w ? { f, cell, w, index: r.widget.index, col: event.x - this.panes.detailLeft - WIDGET_TEXT } : undefined;
  }

  /** A click (or a drag) on a widget: focuses it, and does what the click means at that place on its control. */
  private clickWidget(at: { f: Followed; cell: Cell; w: Widget; index: number; col: number }, dragging = false): boolean {
    const { f, cell, w, index } = at;
    if (!this.actions.setWidget || f.connection !== "connected") return false;
    const sub = this.widgets.active?.cell === cell.id && this.widgets.active.index === index ? this.widgets.active.sub : 0;
    this.widgets.active = { cell: cell.id, index, sub };
    if (!this.section) this.cursor = cell.id;
    this.follow = false;
    const hit = widgetHit(w, widgetValue(f.notebook, w), at.col);
    if (!hit) return false;
    if (w.disabled) { this.note = "This widget is disabled."; return false; }
    if ("type" in hit) { if (!dragging) this.openValue(f, cell, w); return false; }
    if ("value" in hit) {
      if (hit.sub !== undefined) this.widgets.active.sub = hit.sub;
      this.actions.setWidget(f, cell, w, hit.value);
      return hit.drag === true;
    }
    if (dragging) return false;
    const next = nextValue(w, widgetValue(f.notebook, w), hit.action, this.widgets.active.sub);
    if (next) {
      this.widgets.active.sub = next.sub;
      if (next.send) this.actions.setWidget(f, cell, w, next.value);
    }
    return false;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (["press", "click", "drag", "release", "wheel"].includes(event.type)) {
      this.lastInput = Date.now();
      this.syncNotebookTarget();
    }
    if (this.confirming) return { handled: true };
    if (this.messageView) {
      if (event.type === "wheel") { this.messageView.wheel(event.wheelDelta ?? 0); this.tui.requestRender(); }
      return { handled: true };
    }
    if (this.palette) {
      if (event.button === "left" && event.type === "press") return { handled: true, render: false };
      const rect = this.paletteRect;
      const current = paletteBounds(event.width, this.tui.terminal.rows);
      // A resize or snapshot transfer must render fresh hit geometry before a click can execute anything.
      if (!rect || !current || rect.left !== current.left || rect.top !== current.top || rect.width !== current.width || rect.height !== current.height) return { handled: true };
      const inside = event.x >= rect.left && event.x < rect.left + rect.width && event.y >= rect.top && event.y < rect.top + rect.height;
      if (event.type === "wheel" && inside) {
        this.palette.wheel(event.wheelDelta ?? 0);
        this.tui.requestRender();
      } else if (event.button === "left" && event.type === "click") {
        if (!inside) this.palette = undefined;
        else {
          const command = this.palette.selectAt(event.x - rect.left, event.y - rect.top);
          if (command) this.runPaletteCommand(command);
        }
        this.tui.requestRender();
      }
      return { handled: true };
    }
    if (this.tui.terminal.rows < CHROME) return { handled: true };
    if (this.help) {
      if (event.type === "wheel") { this.helpView.wheel(event.wheelDelta ?? 0); this.tui.requestRender(); }
      else if (event.button === "left" && event.type === "press") return { handled: true, render: false };
      else if (event.button === "left" && event.type === "click" && this.helpView.selectCategoryAt(event.x - CONTENT_LEFT, event.y - 1)) this.tui.requestRender();
      return { handled: true };
    }
    if (this.editors.active) return { handled: true };
    if (this.mode === "packages" || (this.mode === "variables" && this.variables.detail)) {
      if (event.type === "wheel" && !this.help && !this.dock) { this.scrollBy(event.wheelDelta ?? 0); this.tui.requestRender(); }
      return { handled: true };
    }
    if (this.timing) return { handled: true };
    // Section reading keeps wheel input for scrolling unless chart inspection is explicit.
    const live = event.type === "wheel" && this.section && !this.live.inspecting ? undefined : this.live.mouse(event);
    if (live) return live;
    if (this.closed) return undefined;
    // A slider dragged with the mouse follows it until the button goes up.
    if (this.widgets.dragging && (event.type === "drag" || event.type === "release")) {
      const at = this.widgetAt({ ...event, y: Math.max(ROWS_TOP, event.y) });
      const f = this.current();
      const cell = f?.notebook.cells.get(this.widgets.dragging.cell);
      const w = cell && this.widgets.cellWidgets(cell)[this.widgets.dragging.index];
      if (f && cell && w) this.clickWidget({ f, cell, w, index: this.widgets.dragging.index, col: at?.cell.id === cell.id && at.index === this.widgets.dragging.index ? at.col : event.x - this.panes.detailLeft - WIDGET_TEXT }, true);
      if (event.type === "release") this.widgets.dragging = undefined;
      this.tui.requestRender();
      return { handled: true };
    }
    if (event.type === "wheel") {
      if (this.help || this.dock) return { handled: true };
      const by = event.wheelDelta ?? 0;
      const pane = this.mode === "cells" ? this.paneAt(event.x, event.y - ROWS_TOP) : undefined;
      const f = this.current();
      // Over the focused widget the wheel changes it (up: more); elsewhere it scrolls.
      const over = this.widgetAt(event);
      if (over && by && this.widgets.active?.cell === over.cell.id && this.widgets.active.index === over.index && this.actions.setWidget && !over.w.disabled) {
        const next = nextValue(over.w, widgetValue(over.f.notebook, over.w), by < 0 ? "inc" : "dec", this.widgets.active.sub);
        if (next?.send) this.actions.setWidget(over.f, over.cell, over.w, next.value);
        this.tui.requestRender();
        return { handled: true };
      }
      if (pane === "detail" && this.tables.active && f) {
        const cell = f.notebook.cells.get(this.tables.active.cell);
        const s = cell && this.tables.sessionFor(f, cell)?.session;
        if (s?.card) this.tables.cardScroll = Math.max(0, this.tables.cardScroll + by);
        else if (s && by) { s.row = Math.max(0, Math.min((s.data().records?.length ?? s.data().rows.length) - 1, s.row + by)); s.rowOffset = Math.max(0, s.rowOffset + by); }
      } else if (pane === "detail") this.detailScroll = Math.max(0, this.detailScroll + by);
      // The stacked outline is centred on the cursor: the wheel moves the cursor.
      else if (pane === "outline" && this.panes.shows === "stacked") { if (f && by) this.step(f, by > 0 ? 1 : -1); }
      else this.move(by);
      this.tui.requestRender();
      return { handled: true };
    }
    if (event.button !== "left" || event.y < ROWS_TOP || event.y >= ROWS_TOP + this.lastPage) return undefined;
    if (event.type === "press") {
      // A press on a slider's bar sets it there and drags it from then on.
      const at = this.dock || this.help ? undefined : this.widgetAt(event);
      if (at && at.w.kind.endsWith("slider") && this.clickWidget(at)) {
        this.widgets.dragging = { cell: at.cell.id, index: at.index };
        this.tui.requestRender();
        return { handled: true, capture: true };
      }
      // Pi turns a press and release into a click only for the component that took the press.
      return { handled: true, render: false };
    }
    if (event.type !== "click") return undefined;
    const f = this.current();
    if (!f || this.dock) return { handled: true };
    const line = event.y - ROWS_TOP;
    const twice = (event.clickCount ?? 1) >= 2;
    if (this.mode === "variables") {
      const r = this.lastRows[this.scroll + line];
      if (r?.variable) {
        const again = this.variables.cursor === r.variable;
        this.variables.cursor = r.variable;
        if (again || twice) this.activate(f);
      }
    } else if (this.paneAt(event.x, line) === "detail") {
      const r = this.lastDetail[this.detailScroll + line - this.panes.detailTop];
      this.focusedBlock = r?.blockId;
      if (this.tables.active && (r?.tableRow !== undefined || r?.tableHeader)) {
        const t = f.notebook.cells.get(this.tables.active.cell);
        const tf = t ? this.tables.sessionFor(f, t, this.tables.active.objectId) : undefined;
        const column = r?.tableColumns?.find(bounds => event.x - this.panes.detailLeft >= bounds.start && event.x - this.panes.detailLeft < bounds.end)?.column;
        if (tf) {
          if (column) tf.session.col = Math.max(0, orderedColumns(tf.data).indexOf(column));
          if (r?.tableHeader && column && this.actions.table) tf.session.toggleSort(f, this.actions.table, column, event.shift);
          else if (r?.tableRow !== undefined) { tf.session.row = r.tableRow; tf.session.card = undefined; }
        }
      } else if (r?.disclosure) {
        if (r.part !== undefined) this.part = r.part;
        this.toggleDisclosure(r.disclosure, r.output);
      } else if (r?.part !== undefined && !r.widget && !r.code) {
        this.part = r.part;
        if (twice) this.activate(f);
      } else if (r?.widget && this.actions.setWidget && f.connection === "connected") {
        this.part = r.part;
        const at = this.widgetAt(event);
        // A slider was set by its press already.
        if (at && !(at.w.kind.endsWith("slider") && widgetHit(at.w, widgetValue(f.notebook, at.w), at.col))) this.clickWidget(at);
        else if (at) this.widgets.active = { cell: at.cell.id, index: at.index, sub: this.widgets.active?.sub ?? 0 };
      } else if (r?.code) {
        const c = this.cursorCell(f);
        if (r.part !== undefined) this.part = r.part;
        const id = this.lastParts[r.part ?? -1]?.cell ?? c?.id;
        const target = id ? f.notebook.cells.get(id) : undefined;
        if (target && (!r.blockId || r.blockId === `${id}:source`)) this.openInlineEditor(f, target, "python");
      }
    } else if (this.paneAt(event.x, line) === "outline") {
      const r = this.lastOutline[this.scroll + line];
      if (r?.cell) {
        const again = this.cursor === r.cell;
        this.cursor = r.cell;
        this.follow = false;
        this.widgets.active = undefined;
        this.tables.active = undefined;
        if (again || twice) this.activate(f);
      }
    }
    this.tui.requestRender();
    return { handled: true };
  }

  dispose(): void {
    if (this.closed) return;
    this.remember();
    this.unsubscribeTarget?.();
    if (!this.closed && !this.actions.docked) Painter.for(this.tui)?.setExclusive(false);
    this.closed = true;
    this.unbindEditor?.();
    if (this.ownsEditors) this.editors.dispose();
    this.packages.dispose();
    clearInterval(this.timer);
    this.scratch?.abort.abort();
    this.dock?.dispose();
    this.dock = undefined;
    this.live.dispose();
  }
}
