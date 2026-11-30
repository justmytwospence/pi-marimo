// Deterministic validation and scratchpad source for guarded notebook operations.
import { createHash } from "node:crypto";
import { pythonJson } from "./edit-cell.ts";

export const MAX_CELLS = 8;
export const MAX_SOURCE_POINTS = 64_000;
export const HASH_PATTERN = "^[a-f0-9]{64}$";
export const KEY_PATTERN = "^[A-Za-z_][A-Za-z0-9_-]*$";

export type CellChange = { kind: "edit"; cell: string; expectedHash: string; code: string } |
  { kind: "create"; key: string; code: string; before?: string; after?: string; hideCode?: boolean };
interface ObservedCell { id: string; name: string; code: string }
type CellRef = { id: string } | { key: string };
type ResolvedChange = { kind: "edit"; id: string; expectedHash: string; code: string } |
  { kind: "create"; key: string; code: string; before?: CellRef; after?: CellRef; hideCode: boolean };
export interface CellOperationPlan {
  expected: [id: string, code: string][];
  changes: ResolvedChange[];
  run: CellRef[];
}

export const sourceHash = (code: string): string => createHash("sha256").update(code, "utf8").digest("hex");
const hashPattern = new RegExp(HASH_PATTERN, "u");
const keyPattern = new RegExp(KEY_PATTERN, "u");

export function assertSourceBound(sources: string[]): void {
  let n = 0;
  for (const source of sources) for (const point of source) {
    if (++n > MAX_SOURCE_POINTS) throw new Error(`Source exceeds ${MAX_SOURCE_POINTS} Unicode code points; narrow the scope.`);
    if (/^[\uD800-\uDFFF]$/u.test(point)) throw new Error("Source must be well-formed Unicode.");
  }
}

export function resolveCell<T extends ObservedCell>(cells: readonly T[], ref: string): T {
  const id = cells.find(cell => cell.id === ref);
  if (id) return id;
  const names = cells.filter(cell => cell.name === ref);
  if (names.length > 1) throw new Error(`Ambiguous cell ${JSON.stringify(ref)}; select it by ID.`);
  if (!names[0]) throw new Error(`No observed cell matches ${JSON.stringify(ref)}.`);
  return names[0];
}

export function planCellOperation(cells: readonly ObservedCell[], changes: CellChange[], run: string[] = []): CellOperationPlan {
  if (!changes.length || changes.length > MAX_CELLS) throw new Error(`Apply requires 1–${MAX_CELLS} changes.`);
  if (run.length > MAX_CELLS) throw new Error(`Run accepts at most ${MAX_CELLS} edited IDs or create keys.`);
  assertSourceBound(changes.map(change => change.code));
  const keys = new Set<string>();
  for (const change of changes) if (change.kind === "create") {
    const { key } = change;
    if (!keyPattern.test(key) || /\s/u.test(key) || keys.has(key) || cells.some(cell => cell.id === key || cell.name === key)) {
      throw new Error(`Invalid, duplicate, or ambiguous create key ${JSON.stringify(key)}.`);
    }
    keys.add(key);
  }
  const edited = new Set<string>();
  const created = new Set<string>();
  const anchor = (ref: string | undefined): CellRef | undefined => {
    if (ref === undefined) return undefined;
    if (created.has(ref)) return { key: ref };
    if (keys.has(ref)) throw new Error(`Anchor ${JSON.stringify(ref)} must refer to an earlier create.`);
    return { id: resolveCell(cells, ref).id };
  };
  const operations = changes.map((change): ResolvedChange => {
    if (change.kind === "edit") {
      const { id, code } = resolveCell(cells, change.cell);
      if (edited.has(id)) throw new Error(`Duplicate edit for cell ${JSON.stringify(id)}.`);
      if (!hashPattern.test(change.expectedHash) || sourceHash(code) !== change.expectedHash) {
        throw new Error(`Source hash mismatch for ${JSON.stringify(id)} in the observed document; inspect before editing.`);
      }
      edited.add(id);
      return { kind: "edit", id, expectedHash: change.expectedHash, code: change.code };
    }
    if (change.before !== undefined && change.after !== undefined) throw new Error("Specify only one of before and after.");
    const before = anchor(change.before), after = anchor(change.after);
    created.add(change.key);
    return { kind: "create", key: change.key, code: change.code, before, after, hideCode: change.hideCode ?? false };
  });
  const selected = new Set<string>();
  const targets = run.map((ref): CellRef => {
    if (selected.has(ref)) throw new Error(`Duplicate run target ${JSON.stringify(ref)}.`);
    selected.add(ref);
    if (edited.has(ref)) return { id: ref };
    if (created.has(ref)) return { key: ref };
    throw new Error(`Run target ${JSON.stringify(ref)} must be an edited cell ID or create key.`);
  });
  return { expected: cells.map(({ id, code }) => [id, code]), changes: operations, run: targets };
}

const receiptPrefix = (id: string) => `pi-marimo-cell-operation-${id}:`;
const sourceConflict = "source conflict; no notebook changes applied";
const runConflict = "source or order changed after the successful edit phase";
const runAncestor = "marimo could run an unselected stale or uninstantiated ancestor";

export function buildCellOperationCode(plan: CellOperationPlan, receiptId: string): string {
  // Scratchpad globals include notebook variables, which may shadow Python builtins.
  return `import builtins as _pi_builtins
import hashlib
import json
import marimo._code_mode as cm

_pi_plan = ${pythonJson(plan)}
_pi_marker = ${pythonJson(receiptPrefix(receiptId))}
_pi_source_conflict = ${pythonJson(sourceConflict)}
_pi_run_conflict = ${pythonJson(runConflict)}
_pi_run_ancestor = ${pythonJson(runAncestor)}

def _pi_emit(_data):
    _pi_builtins.print("\\n" + _pi_marker + json.dumps(_data, separators=(",", ":"), ensure_ascii=False), flush=True)

def _pi_stop(_phase, _reason):
    _pi_emit({"phase": _phase, "reason": _reason})
    raise _pi_builtins.RuntimeError(_reason)

def _pi_hash(_code):
    return hashlib.sha256(_code.encode("utf-8")).hexdigest()

def _pi_matches(_ctx, _expected):
    return _pi_builtins.list(_ctx.cells.keys()) == [_id for _id, _ in _expected] and _pi_builtins.all(
        _ctx.cells[_id].code == _code for _id, _code in _expected
    )

_pi_created = {}
_pi_applied = []

def _pi_id(_ref):
    if _ref is None:
        return None
    return _ref["id"] if "id" in _ref else _pi_created[_ref["key"]]

async with cm.get_context() as _pi_source:
    # Check the entire observed document before queuing anything, including
    # exact source and order at every existing insertion anchor.
    if not _pi_matches(_pi_source, _pi_plan["expected"]) or _pi_builtins.any(
        _pi_hash(_pi_source.cells[_change["id"]].code) != _change["expectedHash"]
        for _change in _pi_plan["changes"] if _change["kind"] == "edit"
    ):
        _pi_stop("source-conflict", _pi_source_conflict)
    for _pi_change in _pi_plan["changes"]:
        if _pi_change["kind"] == "edit":
            _pi_cell = _pi_change["id"]
            _pi_source.edit_cell(_pi_cell, code=_pi_change["code"])
            _pi_applied.append({"kind": "edit", "id": _pi_cell})
        else:
            _pi_cell = _pi_source.create_cell(
                _pi_change["code"], before=_pi_id(_pi_change.get("before")),
                after=_pi_id(_pi_change.get("after")), hide_code=_pi_change["hideCode"],
            )
            _pi_created[_pi_change["key"]] = _pi_cell
            _pi_applied.append({"kind": "create", "key": _pi_change["key"], "id": _pi_cell})

# This is the successful source context's own post-transaction document, not
# a second read that might acknowledge a different editor's changes.
_pi_canonical = [[_pi_cell, _pi_source.cells[_pi_cell].code] for _pi_cell in _pi_source.cells.keys()]
_pi_canonical_codes = _pi_builtins.dict(_pi_canonical)
for _pi_effect in _pi_applied:
    _pi_effect["hash"] = _pi_hash(_pi_canonical_codes[_pi_effect["id"]])
_pi_receipt = {"phase": "source", "effects": _pi_applied}
_pi_emit(_pi_receipt)
if _pi_plan["run"]:
    try:
        async with cm.get_context() as _pi_run:
            if not _pi_matches(_pi_run, _pi_canonical):
                _pi_stop("run-skipped", _pi_run_conflict)
            _pi_selected = [_pi_id(_pi_ref) for _pi_ref in _pi_plan["run"]]
            _pi_graph = _pi_run.graph
            # marimo can implicitly execute pending and stale ancestors and a
            # stale setup cell. Fail closed if the graph cannot exclude that.
            if _pi_builtins.any(_pi_cell not in _pi_graph.cells for _pi_cell, _ in _pi_canonical) or _pi_builtins.any(
                _pi_graph.cells[_pi_cell].stale and _pi_cell not in _pi_selected
                for _pi_cell in _pi_builtins.set().union(*(_pi_graph.ancestors(_pi_root) for _pi_root in _pi_selected),
                    {"setup"}.intersection(_pi_graph.cells))
            ):
                _pi_stop("run-skipped", _pi_run_ancestor)
            for _pi_cell in _pi_selected:
                _pi_run.run_cell(_pi_cell)
    finally:
        # Available even after a failed run, or if run stdout displaced the first copy.
        _pi_emit(_pi_receipt)
`;
}

export type SourceEffect = { kind: "edit"; id: string; hash: string } | { kind: "create"; key: string; id: string; hash: string };
export type CellOperationReceipt = { source: "conflict" | "unconfirmed" } |
  { source: "confirmed"; effects: SourceEffect[]; runSkipped?: string };

const object = (v: unknown): Record<string, unknown> | undefined => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const exactKeys = (v: object, keys: string[]): boolean => Object.keys(v).length === keys.length && keys.every(key => Object.hasOwn(v, key));

/** Only complete, exact marked lines from the matching native execution are evidence. */
export function parseCellOperationReceipt(stdout: string, plan: CellOperationPlan, receiptId: string): CellOperationReceipt {
  const prefix = receiptPrefix(receiptId);
  const unconfirmed = { source: "unconfirmed" } as const;
  let effects: SourceEffect[] | undefined;
  let sourceCount = 0;
  let conflict = false;
  let runSkipped: string | undefined;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith(prefix)) continue;
    try {
      const payload = line.slice(prefix.length);
      const value = object(JSON.parse(payload));
      // The generated JSON is compact and canonical. Round-trip also rejects
      // duplicate properties which JSON.parse would otherwise silently accept.
      if (!value || JSON.stringify(value) !== payload) return unconfirmed;
      if (exactKeys(value, ["phase", "reason"])) {
        if (value.phase === "source-conflict" && value.reason === sourceConflict && !conflict) { conflict = true; continue; }
        if (plan.run.length && value.phase === "run-skipped" && !runSkipped && (value.reason === runConflict || value.reason === runAncestor)) {
          runSkipped = value.reason;
          continue;
        }
      }
      if (!exactKeys(value, ["phase", "effects"]) || value.phase !== "source" || !Array.isArray(value.effects) ||
        value.effects.length !== plan.changes.length || ++sourceCount > (plan.run.length ? 2 : 1)) return unconfirmed;
      const used = new Set(plan.expected.map(([id]) => id));
      const parsed = value.effects.map((candidate: unknown, i): SourceEffect => {
        const e = object(candidate), requested = plan.changes[i]!;
        if (!e || e.kind !== requested.kind || typeof e.id !== "string" || !e.id || /[\s\u0000-\u001f]/u.test(e.id) || typeof e.hash !== "string" || e.hash.length !== 64 || !hashPattern.test(e.hash)) throw new Error("Invalid effect");
        if (requested.kind === "edit" && exactKeys(e, ["kind", "id", "hash"]) && e.id === requested.id) return { kind: "edit", id: e.id, hash: e.hash };
        if (requested.kind === "create" && exactKeys(e, ["kind", "key", "id", "hash"]) && e.key === requested.key && !used.has(e.id)) {
          used.add(e.id);
          return { kind: "create", key: requested.key, id: e.id, hash: e.hash };
        }
        throw new Error("Effect differs from request");
      });
      if (effects && JSON.stringify(parsed) !== JSON.stringify(effects)) return unconfirmed;
      effects = parsed;
    } catch { return unconfirmed; }
  }
  if (conflict && !effects && !runSkipped) return { source: "conflict" };
  if (effects && !conflict) return { source: "confirmed", effects, ...(runSkipped ? { runSkipped } : {}) };
  return unconfirmed;
}
