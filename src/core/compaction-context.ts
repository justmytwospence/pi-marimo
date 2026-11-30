// Deterministic notebook facts for Pi's existing compaction. Scientific conclusions
// remain the summarizer's responsibility; this module never reads or runs Python.
import type { ExecutionRecord } from "./execution.ts";

export interface CompactionNotebook {
  identity: string;
  lines: readonly string[];
}

const LIMIT = 6000;
const INSTRUCTIONS = "Preserve the scientific assumptions, rejected alternatives, uncertainty and open questions from the conversation. Never turn omitted or unverified output into findings.";

/** Facts only; bounded and explicit about omission. */
export function notebookCompactionContext(notebooks: readonly CompactionNotebook[], records: readonly ExecutionRecord[]): string | undefined {
  if (!notebooks.length && !records.length) return undefined;
  const candidates: string[] = [];
  const outstanding = records.filter(r => r.state === "starting" || r.state === "running" || r.state === "reconnecting" || r.delivery === "pending" || r.delivery === "queued");
  const terminal = records.filter(r => !outstanding.includes(r)).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  // Execution handles are needed for safe continuation; reserve the first part
  // of the budget for them before potentially numerous notebook error lines.
  for (const r of outstanding.slice(0, 12)) candidates.push(`Execution ${r.id}: ${r.state} · ${r.target.canonicalPath}`);
  for (const r of terminal.slice(0, 8)) candidates.push(`Execution ${r.id}: ${r.state} · ${r.target.canonicalPath}`);
  let omitted = Math.max(0, outstanding.length - 12) + Math.max(0, terminal.length - 8);
  for (const notebook of notebooks) {
    candidates.push(`Notebook: ${notebook.identity}`);
    for (const line of notebook.lines) {
      if (/ERROR|not run:|stale|blocked|RUNNING|queued|edited, not rerun/iu.test(line)) candidates.push(`  ${line.trim()}`);
    }
  }
  const header = "Notebook facts observed by pi-marimo (not verified scientific results):";
  const footer = "Use marimo_cells to inspect the current notebook and marimo_execution to retrieve retained execution evidence. " + INSTRUCTIONS;
  const lines = [header];
  const budget = LIMIT - Array.from(`\n${footer}\n999999 facts omitted; inspect current state.`).length;
  for (const line of candidates) {
    if (Array.from([...lines, line].join("\n")).length > budget) omitted++;
    else lines.push(line);
  }
  if (omitted) lines.push(`${omitted} facts omitted; inspect current state.`);
  lines.push(footer);
  return lines.join("\n");
}
