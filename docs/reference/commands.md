# Commands and tools

The `/marimo` command and the tools the agent can call.

## `/marimo`

| command | |
|---|---|
| `/marimo` | pick which open notebooks to follow, or Auto or Off |
| `/marimo new <file.py>` | create a notebook, start it and open it |
| `/marimo edit [file]` | open a notebook, starting its server when none serves it |
| `/marimo view [file]` | the busiest notebook, or the one named, full screen (docked with `view.split`) |
| `/marimo split [file]` | dock the busiest notebook, or the one named; again with no file, close it |
| `/marimo stop [file]` | stop a server Pi started |
| `/marimo open` | open a notebook that waits in no browser, in the browser |
| `/marimo auto`, `/marimo off` | follow every notebook under the working directory (default); follow none |
| `/marimo show` | print what the agent sees |
| `/marimo diagnose [notebook]` | report read-only connection and observed cell diagnostics for followed notebooks |
| `/marimo watch [file]` | subscribe to the notebook's currently observed execution wave |
| `/marimo executions` | list this session/branch's execution records |
| `/marimo unwatch <id>` | unsubscribe without interrupting Python |
| `/marimo attach` | reattach Pi to notebook messages after you detached it in marimo |
| `/marimo lens` | open and recently addressed Lens selections |
| `/marimo chart <cell>`, `/marimo inspect` | a cell's chart in the chat; drive the newest one |

A server Pi starts keeps running across `/reload` and stops when Pi exits, with `/marimo stop`, or with `S` twice in its view.

`/marimo diagnose` reports all followed notebooks; provide an exact full path or unique basename to select one. It reports registry and observer state, including connection errors and attention statuses, without running Python or inspecting the browser. Observed delivery does not prove a chart painted, and in lazy mode saved-but-unrun edits retain old output. Do not rerun expensive cells merely to diagnose synchronization.

## Tools the agent can call

| tool | purpose |
|---|---|
| `marimo_execute` | run Python through the official CLI; return a result within its wait (30 s by default) or a background execution handle |
| `marimo_cells` | inspect observed notebook state or apply guarded cell edits and creations with explicitly selected runs |
| `marimo_watch` | subscribe to the currently observed notebook execution wave, including its queued descendants; executes no Python |
| `marimo_execution` | list execution records, inspect one result, or unsubscribe without interrupting Python |
| `marimo_chart` | show a chart from a followed notebook in the chat transcript (live when it is Plotly) and give the agent its picture; `show: false` lets the agent look without showing it |

### `marimo_cells`

Select a notebook with the optional `notebook` and `url` selectors; the target must be unambiguous.

- `action: "inspect"` accepts up to eight cell IDs or names in `cells` and `includeCode` (default `false`). With no cells it returns an outline and attention summary. Selected cells include source hashes, definitions, references, status and directly affected descendants; requested source is limited to 64,000 total code points. This is the last observed document, not a fresh Python evaluation.
- `action: "apply"` takes 1–8 `changes`: edits `{ kind: "edit", cell, expectedHash, code }` or creations `{ kind: "create", key, code, before?, after?, hideCode? }`. Create keys are unique; anchors may refer to an existing cell or an earlier create key, and `before` and `after` are mutually exclusive. `hideCode` defaults to `false`; total new source is limited to 64,000 code points. Inspect for the expected hash first.
- `run` defaults to an empty list and may select up to eight edited cell IDs or create keys. No cells are implicitly selected, though marimo may run reactive descendants. `yield_ms` uses the `marimo_execute` wait range and default.

The live source and anchors are checked before changes are queued. Source acknowledgement, Python completion and descendant status are distinct: an interrupted or unknown outcome without acknowledgement does not establish whether source changed, and must not be automatically retried. The check is best-effort: another editor or process can change the notebook between the checked snapshot and marimo's commit.

### `marimo_execution` output

Use `view: "output"` with an execution `id` to page retained evidence: `stream` is `"stdout"` (default) or `"stderr"`, `offset` is a zero-based Unicode code point offset (default 0), and `limit` defaults to 4,000 (range 1–16,384). The response gives the retained length, retention-loss byte count and next offset. `view: "summary"` is the default. Paging is read-only and executes no Python; it cannot recover bytes already discarded by retention. Saved terminal evidence is subject to the originating session and branch.

