# Working with the agent

Ask about a cell, review what the agent changed, and see what the agent sees.

## Pairing with the agent

- **Ask (`a`).** A prompt docks at the bottom of the view. Your message goes to the agent with the notebook, cell and section you were looking at, and with the marimo-pair flags for the notebook. While the agent works it goes in as a follow-up.
- **The agent's changes.** Cells changed since your last message are marked `changed` or `new`, counted in the header, and removed cells are listed. `c`/`C` jump to them and `d` shows the diff. They clear with your next prompt.
- **Scratchpad (`:`).** Run Python against the notebook's globals without changing a cell; what it prints streams above the prompt.
- **Lens marks (`m`).** With [marimo-lens](https://marimo-team.github.io/marimo-lens/) in the notebook, `m` marks the cell with a note, as pointing at it in the browser does; the agent's Lens skill reads it.

## Browser and Pi together

Pi can observe the same kernel as a browser, whether the browser or Pi connected first. Pi uses its own observer identity rather than replacing the browser's connection. Marimo determines each client's editor or interactor capabilities; connecting Pi first does not grant the browser extra editing permissions.

If multiple kernels hold the same notebook, or Pi cannot verify which kernel it would observe, observation is refused rather than risking the browser connection or showing another kernel's state. Use `/marimo diagnose [notebook]` to inspect the connection and observed cell statuses without running Python. It does not inspect the browser or prove that a chart painted. Source delivery, execution and browser rendering are separate: in lazy mode, saved but unrun edits leave the old output until explicitly run. Do not rerun expensive cells merely to diagnose synchronization.

## Reverting the agent's changes

`c` / `C` jump between the cells the agent changed since your last message, and `d` shows the change as a diff. Under the diff, pi-marimo lists the cells that rerun when the cell runs (its dataflow descendants).

`u` puts the cell's code back to what it was before the agent's change. It asks first, naming the downstream cells it affects, and offers **Revert** or **Revert and run**. For a cell the agent created, `u` offers to delete it. The revert goes through marimo's code mode as a single attempt: if the cell changed elsewhere in the meantime, nothing is overwritten. Moves, renames and deletions are not reverted from here.

## Messages from the notebook

On a host-capable marimo (currently marimo main), pi-marimo attaches to each notebook the session uses as an agent named **Pi**: marimo's own editor lists it in the notebook footer, the way it lists Claude Code or Codex. When the notebook sends its agent a message (the marimo pair UI, or `POST /api/pair/notebooks/<id>/messages`), the message arrives in Pi as a prompt starting `Agent message from marimo (notebook <path>).`, a follow-up if the agent is busy.

If you detach Pi in marimo, it stays detached; `/marimo attach` reattaches. `"pair": { "inbox": false }` turns this off. Released marimo (0.25.x) does not publish a host record, so nothing happens there. See [Compatibility](../compatibility.md).

## What the agent sees

When you send a prompt, pi-marimo adds the state of the notebooks this session uses right after it, as a hidden message the model sees:

- the current notebook in full: its headings, one line per code cell with what it defines, and what needs attention (running, queued, errors, stale, edited, changed in the browser, widgets you set);
- every other notebook the agent worked in during the last three prompts, also in full; the rest as short outlines;
- each notebook's `marimo-pair --url … --file …` flags, and open Lens selections.

By default, the first update is a full baseline; later prompts add changes and explicitly clear removed state. Unchanged state stays in force, and an identical state adds nothing. These are prompt-time snapshots, not continuously refreshed state. Earlier messages are not rewritten; normal Pi compaction can still replace conversation history. When a complete baseline and change chain no longer survives, the next prompt supplies a fresh baseline. `"contextMode": "full"` uses full updates instead, `/marimo show` prints a complete current outline, and `"context": false` turns automatic context off.

For bounded source work, the agent can use `marimo_cells` to inspect the last observed document or apply guarded edits and creations, with runs explicitly selected. Inspection does not evaluate Python. The source check is best-effort: another editor or process can change the notebook between the checked snapshot and marimo's commit. Source effects and run outcomes are separate: a source change can succeed even if a subsequent run fails or is unconfirmed, and reactive descendants may run. Exploratory Python and operations outside this surface still use `marimo_execute`; scientific decisions remain in the conversation. See [Commands and tools](../reference/commands.md).

During normal Pi compaction, pi-marimo supplies bounded notebook and execution facts and asks the compactor to preserve scientific context. This is not a scientific journal or a guarantee that every assumption or output survives. An extension that supplies its own summary may ignore these facts; inspect the notebook and retained execution evidence when needed. pi-marimo does not change compaction thresholds or trigger compaction.
