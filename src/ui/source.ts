// The followed notebooks as a source of background work (activity.ts), like pi-bg's tasks and
// pi-subagents' runs:
// - Rows in pi-bg's `/tasks` view, tagged `notebook`: running while a cell runs or is queued,
//   failed when its last run broke cells (until the user's next message, or `x`), idle otherwise.
//   Enter opens the notebook full screen (view.ts); `x` twice interrupts the kernel. While a pi-bg
//   job drives the run, the row stands for that job too (pi-bg hides the job's own) and names it.
// - Rows under the prompt, one per notebook this session uses (`○ fit.py :2718 · idle`), plus servers
//   open in no browser and pinned files not open; they replace the footer lines. They are the pill's
//   `rows` (activity.ts), so a host (pi-subagents' list, or pi-bg's pill) draws them, and alone
//   pi-marimo draws its own. ↓ at the prompt selects them, Enter opens the notebook's view (a server
//   open in no browser opens in the browser), `x` twice interrupts a running one. A notebook's name
//   is an OSC 8 link to its server's editor, so a click on the name opens it in the browser (pill.ts
//   leaves link presses to Pi); a click elsewhere on the row opens the view as Enter does.
// - marimo-lens selections the user made since their last message add `2 selections` to the pill,
//   and every open selection is counted in the notebook's row.
import { getCapabilities, hyperlink } from "@earendil-works/pi-tui";
import { basename } from "../core/io.ts";
import { shortWhere, statusParts } from "../core/render.ts";
import { interruptKey, notebookKey } from "./identity.ts";
import { elapsed, formatDuration } from "../core/render.ts";
import { runTime } from "./time.ts";
import type { Followed } from "../core/watcher.ts";
import { busy } from "../core/hold.ts";
import { kernelStateParts, lensParts } from "../bg.ts";
import type { ActivityEntry, ActivityPill, ActivitySection, ActivityTheme } from "../activity.ts";

interface Run {
  since: number;
  startErrors: Set<string>;
}

interface Ended {
  at: number;
  ms: number;
  failed: boolean;
  /** Short row text: `ran 4s`, `failed after 2s`, `interrupted`. */
  summary: string;
  /** The native summary it came from, to notice a newer outcome. */
  source?: string;
}

type Activity = { running: boolean; startedAt?: number; detail: string[]; failed?: boolean; endedAt?: number; summary?: string; outcome?: string };

/** A native outcome in a few words; the full summary stays in the execution record for the agent. */
function outcomeText(native: Activity, ms: number, broke = 0): string {
  const errors = broke ? ` · ${broke} error${broke === 1 ? "" : "s"}` : "";
  const outcome = native.outcome ?? (native.failed ? "failed" : "succeeded");
  if (outcome === "succeeded") return `ran ${formatDuration(ms)}${errors}`;
  if (outcome === "failed") return `failed after ${formatDuration(ms)}${errors}`;
  if (outcome === "interrupted") return `interrupted after ${formatDuration(ms)}`;
  return "outcome unknown";
}

/** `fit.py:2718 · running Model fit 0:12 · 2 queued · 1 error: ...`: the notebook as the footer drew it, in the same colors. */
export function footerLine(name: string, where: string | undefined, parts: string[] | ((th: ActivityTheme) => string[]), waiting = false, url?: string) {
  return (th: ActivityTheme): string => {
    const styled = waiting ? th.fg("muted", name) : th.bold(th.fg("accent", name));
    // The name links to the notebook in the browser where the terminal shows links.
    const label = url && getCapabilities().hyperlinks ? hyperlink(styled, url) : styled;
    const head = `${label}${where ? `${where.startsWith(":") ? "" : " "}${th.fg("dim", where)}` : ""}`;
    const rest = typeof parts === "function" ? parts(th) : parts;
    return [head, ...rest.filter(Boolean)].join(th.fg("dim", " · "));
  };
}

/** Where a followed notebook opens in the browser: its server's editor on its file. */
export const notebookUrl = (a: { url: string; path: string }): string => `${a.url}/?file=${encodeURIComponent(a.path)}`;

export interface SourceActions {
  followed(): Followed[];
  open(key: string, ui: unknown): Promise<void>;
  interrupt(f: Followed): Promise<void>;
  /** Something changed that whoever shows the source should redraw. */
  changed(): void;
  /** Whether a host shows the pill now. */
  hostedChanged(hosted: boolean): void;
  /** The pi-bg jobs running this notebook's cells, whose rows this one stands for. */
  drivers?(f: Followed): string[];
  /** The pi-bg servers standing for this notebook. */
  servers?(f: Followed): string[];
  /** Native execution activity supplements document-cell state without requiring a companion package. */
  executionActivity?(f: Followed): Activity;
  /** The followed notebooks this session uses, which the rows under the prompt list (default: all followed). */
  engaged?(): Followed[];
  /** Opens a URL in the browser. */
  openUrl?(url: string): void;
  /** Enter on a notebook open nowhere: starts its session here, then shows it. Without it, the browser opens. */
  openUnopened?(u: Unopened): Promise<void>;
  /** Notebooks with no session to follow yet (a running server open in no browser, a pinned file not open). */
  unopened?(): Unopened[];
}

/** A notebook listed in the rows under the prompt that is not followed: opening it opens its server in the browser. */
export interface Unopened {
  key: string;
  path: string;
  /** Its server, `:2718`, when known. */
  where?: string | undefined;
  /** `not open`. */
  state: string;
  /** Where the browser opens it, when there is a server. */
  url?: string | undefined;
  /** Its server, the file it serves and its notebook id, which Enter opens by starting its kernel. */
  server?: string | undefined;
  file?: string | undefined;
  notebookId?: string | undefined;
}

export class NotebookSource {
  private runs = new Map<string, Run>();
  private ended = new Map<string, Ended>();
  private dismissed = new Set<string>();
  private dismissedAt = 0;
  private hosts = new Set<string>();
  private lastKey = "";
  /** When each open Lens selection (path + id) was first seen. */
  private lensSince = new Map<string, number>();
  readonly section: ActivitySection;

  constructor(private readonly actions: SourceActions) {
    this.section = {
      id: "marimo",
      title: "notebooks",
      noun: "notebook",
      entries: (now) => this.entries(now),
      open: (key, ui) => {
        const other = this.actions.unopened?.().find((u) => u.key === key);
        if (other) {
          if (this.actions.openUnopened && other.server) {
            // No browser needed; if the server cannot be reached this way, the browser is the fallback.
            return this.actions.openUnopened(other).catch(() => { if (other.url) this.actions.openUrl?.(other.url); });
          }
          if (other.url) this.actions.openUrl?.(other.url);
          return Promise.resolve();
        }
        return this.actions.open(key, ui);
      },
      canStop: (key) => {
        const f = this.actions.followed().find((o) => notebookKey(o) === key);
        return !!f && f.connection === "connected" && this.busy(f);
      },
      stop: (key) => {
        const f = this.actions.followed().find((o) => notebookKey(o) === key);
        if (f && f.connection === "connected" && this.busy(f)) return this.actions.interrupt(f);
      },
      dismiss: (key) => {
        this.dismissed.add(key);
        this.actions.changed();
      },
      pill: (now) => this.pill(now),
      openDialog: (ui) => {
        const path = this.busiest();
        return path ? this.actions.open(path, ui) : Promise.resolve();
      },
      setHosted: (on, host) => {
        const before = this.hosts.size > 0;
        if (on) this.hosts.add(host ?? "subagents");
        else this.hosts.delete(host ?? "subagents");
        if (before !== this.hosts.size > 0) this.actions.hostedChanged(this.hosts.size > 0);
      },
    };
  }

  get hosted(): boolean {
    return this.hosts.size > 0;
  }

  resetHosts(): void {
    this.hosts.clear();
  }

  /** The user sent a message: failures before it no longer alert. */
  seen(now = Date.now()): void {
    this.dismissedAt = now;
    this.actions.changed();
  }

  private busy(f: Followed): boolean {
    return busy(f) || this.actions.executionActivity?.(f).running === true;
  }

  /** Tracks each notebook's runs from the latest state; tells the hosts when anything shown changed. */
  update(followed: Followed[], now = Date.now()): void {
    const paths = new Set(followed.map(notebookKey));
    for (const f of followed) {
      const path = notebookKey(f);
      const run = this.runs.get(path);
      const native = this.actions.executionActivity?.(f);
      if (this.busy(f)) {
        if (!run) {
          this.runs.set(path, { since: native?.startedAt ?? now, startErrors: new Set(f.notebook.errors().map((c) => c.id)) });
          this.dismissed.delete(path);
        }
        continue;
      }
      // Even an inline request can fail before the next row render observes it running.
      const previous = this.ended.get(path);
      if (native?.endedAt !== undefined && native.summary && (native.endedAt > (previous?.at ?? -Infinity)
        || (native.endedAt === previous?.at && (native.summary !== previous.source || (native.failed === true) !== previous.failed)))) {
        const ms = Math.max(0, native.endedAt - (native.startedAt ?? native.endedAt));
        this.ended.set(path, { at: native.endedAt, ms, failed: native.failed === true, summary: outcomeText(native, ms), source: native.summary });
      }
      if (!run || f.connection !== "connected") continue;
      this.runs.delete(path);
      const broke = f.notebook.errors().filter((c) => !run.startErrors.has(c.id)).length;
      const at = native?.endedAt ?? now;
      const ms = Math.max(0, at - run.since);
      this.ended.set(path, { at, ms, failed: native?.failed === true || broke > 0, summary: outcomeText(native?.summary ? native : { running: false, detail: [] }, ms, broke), source: native?.summary });
    }
    for (const p of [...this.runs.keys(), ...this.ended.keys()]) if (!paths.has(p)) { this.runs.delete(p); this.ended.delete(p); }
    const open = new Set<string>();
    for (const f of followed) {
      if (f.connection !== "connected") continue;
      for (const s of f.notebook.lens.selections()) {
        const key = `${notebookKey(f)}\0${s.id}`;
        open.add(key);
        if (!this.lensSince.has(key)) this.lensSince.set(key, now);
      }
    }
    // A disconnected notebook keeps its selections until it reconnects and says otherwise.
    for (const key of this.lensSince.keys()) {
      const path = key.slice(0, key.indexOf("\0"));
      const f = followed.find((o) => notebookKey(o) === path);
      if (!open.has(key) && (!f || f.connection === "connected")) this.lensSince.delete(key);
    }
    const key = JSON.stringify([followed.map((f) => [notebookKey(f), f.connection, this.busy(f), kernelStateParts(f), lensParts(f), this.actions.executionActivity?.(f)]), this.pill(now)]);
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.actions.changed();
    }
  }

  private alerting(path: string): boolean {
    const e = this.ended.get(path);
    return !!e && e.failed && e.at > this.dismissedAt && !this.dismissed.has(path) && !this.runs.has(path);
  }

  /** Open Lens selections of a notebook made after the user's last message. */
  private lensNew(f: Followed): number {
    if (f.connection !== "connected") return 0;
    const path = notebookKey(f);
    return f.notebook.lens.selections().filter((s) => (this.lensSince.get(`${path}\0${s.id}`) ?? 0) > this.dismissedAt).length;
  }

  entries(now: number, list: Followed[] = this.actions.followed()): ActivityEntry[] {
    return list.map((f) => {
      const path = notebookKey(f);
      const run = this.runs.get(path);
      const ended = this.ended.get(path);
      const native = this.actions.executionActivity?.(f);
      const state = kernelStateParts(f).filter(part => part !== "idle" || !native?.running);
      const status: ActivityEntry["status"] = run ? "running" : this.alerting(path) ? "failed" : "done";
      const stats = run ? elapsed(now - run.since) : ended ? `${ended.summary} · ${runTime(ended.at, now)}` : f.connection === "connected" ? "idle" : f.connection;
      return {
        key: path,
        stopToken: interruptKey(f),
        label: basename(f.attachment.path),
        detail: [...state, ...(native?.detail ?? []), ...lensParts(f), ...(run ? (this.actions.drivers?.(f) ?? []).map((name) => `bg ${name}`) : []), ...(this.actions.servers?.(f) ?? []).map((name) => `server ${name}`)].join(" · "),
        status,
        stats,
        startedAt: run?.since ?? (ended ? ended.at - ended.ms : f.notebook.lastActivity),
        ...(run ? {} : { endedAt: ended?.at ?? f.notebook.lastActivity }),
      };
    });
  }

  /**
   * The rows under the prompt, one per notebook this session uses, then those not open anywhere, in
   * file order so they hold still: `○ fit.py  :2718 · idle`, `● fit.py  :2718 · running Model fit  0:12`.
   */
  rows(now: number): ActivityEntry[] {
    const engaged = this.actions.engaged?.() ?? this.actions.followed();
    const followed = this.entries(now, engaged).map((e, i) => {
      const f = engaged[i]!;
      const where = shortWhere(f.attachment.url);
      // The connection and `idle` are already in the detail.
      const stats = e.stats === "idle" || e.stats === f.connection ? "" : e.stats;
      const sp = statusParts(f.notebook, f.attachment, f.connection, now);
      const ended = this.ended.get(notebookKey(f));
      const native = this.actions.executionActivity?.(f);
      const extras = [...(native?.detail ?? []), ...lensParts(f), ...(this.runs.has(notebookKey(f)) ? (this.actions.drivers?.(f) ?? []).map((n) => `bg ${n}`) : []), ...(this.actions.servers?.(f) ?? []).map((n) => `server ${n}`)];
      const line = footerLine(sp.notebook, where, (th) => [
        sp.connection !== "connected" ? th.fg("warning", sp.connection) : "",
        sp.running ? `${th.fg("warning", "running")} ${sp.running.section || `cell ${sp.running.cell}`}${sp.running.elapsed ? th.fg("dim", ` ${sp.running.elapsed}`) : ""}` : "",
        sp.queued ? th.fg("muted", `${sp.queued} queued`) : "",
        sp.errors ? `${th.fg("error", `${sp.errors} error${sp.errors === 1 ? "" : "s"}`)}${sp.firstError ? `${th.fg("dim", ":")} ${th.fg("muted", sp.firstError)}${sp.errors > 1 ? th.fg("muted", ` +${sp.errors - 1}`) : ""}` : ""}` : "",
        ...extras.map((x) => th.fg("dim", x)),
        ...(!sp.running && !native?.running && ended ? [th.fg("dim", `${ended.summary} · ${runTime(ended.at, now)}`)] : []),
      ], false, notebookUrl(f.attachment));
      return { path: f.attachment.path, entry: { ...e, detail: [where, e.detail].filter(Boolean).join(" · "), stats, line } };
    });
    const unopened = (this.actions.unopened?.() ?? []).map((u) => ({
      path: u.path,
      entry: {
        key: u.key,
        label: basename(u.path),
        detail: [u.where, u.state].filter(Boolean).join(" · "),
        status: "done" as const,
        stats: "",
        startedAt: 0,
        line: footerLine(basename(u.path), u.where, (th) => [th.fg("dim", u.state)], true, u.url),
      },
    }));
    return [...followed, ...unopened].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((r) => r.entry);
  }

  /** Rows for the notebooks (selectable like tasks and subagents), plus `2 selections` while new ones wait for a reply. */
  pill(now: number): ActivityPill | undefined {
    const rows = this.rows(now);
    const selections = this.actions.followed().reduce((n, f) => n + this.lensNew(f), 0);
    if (!rows.length && !selections) return undefined;
    return { label: selections ? `${selections} selection${selections === 1 ? "" : "s"}` : "", ...(rows.length ? { rows } : {}) };
  }

  /** How the notebook's last run went, for its view: `ran 2m 3s · 1 error · 5m ago`. */
  lastRun(f: Followed, now = Date.now()): string | undefined {
    const ended = this.ended.get(notebookKey(f));
    return ended ? `${ended.summary} · ${runTime(ended.at, now)}` : undefined;
  }

  /** The notebook to open from the pill: a running one, then a failed one, then the current one. */
  busiest(): string | undefined {
    const followed = this.actions.followed();
    const selected = followed.find((f) => this.runs.has(notebookKey(f))) ?? followed.find((f) => this.alerting(notebookKey(f)))
      ?? followed.find((f) => this.lensNew(f) > 0) ?? followed[0];
    return selected ? notebookKey(selected) : undefined;
  }
}
