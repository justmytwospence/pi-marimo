# Changelog

## Unreleased

- Sessions in different checkouts of one repository (a worktree's and the main one's) keep to their own copies of a notebook. A session forked into another checkout no longer brings along the notebooks its parent opened elsewhere, which it followed and counted as its own; saved notebook lists now record the checkout they belong to.
- Notebooks a session opened itself no longer count against `maxNotebooks`, so one opened on purpose is always followed, and shows while it waits for a kernel, however many others run.
- A bare notebook file name (`nb.py`) means the file in the working directory when there is one, never another checkout's followed or waiting copy of the same name.

## 0.14.0

- A click on a notebook's name in the rows under the prompt opens it in the browser; the name is a link to its server's editor. A click elsewhere on the row still opens Pi's view.

## 0.13.2

- The rows under the prompt say how a notebook's last Python request ended in a few words (`ran 2.4s · 7m ago`, `failed after 1.2s`, `interrupted`, `outcome unknown`) instead of the agent-facing sentence "Python request succeeded; notebook descendants may still be running or have errors.", which stays in the execution record.

## 0.13.1

- After an upgrade, `/reload` now picks up the new release's Python execution: the process-wide execution host survived reloads with the old release's code, so a Pi started before 0.12 kept calling `marimo pair execute --session host-nb-…`, which marimo 0.26 rejects with "No notebook host-nb-…". An idle host from another load is replaced at session start; a busy one is kept until it is idle.
- `marimo_execute` and `marimo_cells` accept a notebook path through a symlink (such as macOS `/tmp`), matching it by its canonical path.

## 0.13.0

- The agent can open notebooks itself: `marimo_execute` and `marimo_cells` given a notebook path Pi does not follow yet start its waiting server's kernel, or a server, before they run; a `marimo_cells` apply of only creates on a new `.py` path makes the notebook. Before, only `/marimo edit` and `/marimo new` could.
- Pi starts a notebook with its project's marimo: the nearest `uv.lock` or `.venv` above the notebook, not only a `uv.lock` in Pi's directory, before the marimo on the PATH. A marimo older than 0.26 is refused by name before it starts, instead of a notebook that never appears.

## 0.12.0

- **Breaking:** requires marimo 0.26 or later. Pi finds, watches and runs notebooks through marimo's host API: token-protected servers are followed too, kernels Pi starts keep running after Pi exits, and widget values a browser set before Pi connected are not shown until they change.
- Pi's agent attachment asks marimo for attachment and custom events only (`kinds`, marimo 0.26), instead of every notebook event.

## 0.11.0

- Pi observers use their own consumer identities so they do not replace the browser's connection. Observation refuses duplicate or unverifiable kernels rather than risking the editor or following the wrong kernel.
- `/marimo diagnose [notebook]` reports read-only connection and observed cell diagnostics without running Python; it cannot determine whether the browser painted a chart.
- Notebook context uses a full baseline and subsequent state changes by default; `contextMode: "full"` retains full updates. Normal Pi compaction remains the history-reduction boundary.
- Execution receipts preview long stdout while retaining bounded evidence for expanded cards and `marimo_execution` output paging. Retention loss is distinct from preview omission.
- `marimo_cells` inspects observed notebook state and applies bounded, source-guarded edits and creations with explicitly selected runs. Source effects and run outcomes are reported separately.
- Normal compaction receives bounded notebook facts, and an offline context measurement command estimates direct text footprint without model calls.

## 0.10.0

- The dock follows the agent between notebooks; `J` pins a notebook or resumes following, independently of cell following. Reading positions are retained when switching.

## 0.9.2

- Pi targets the followed marimo kernel for notebook edits and runs, whether a browser is attached or not. An initial browser-free action waits for that kernel to be ready. Source updates do not implicitly rerun unrelated cells.

## 0.9.1

- The notebook rows under the prompt no longer walk the whole session and copy every run's output on each screen redraw, which kept long idle sessions busy.

## 0.9.0

- The outline names chart cells by the chart's title or axes and table cells by the variable they display, instead of a row of identical `chart` and `table` entries. A cell that defines only private `_` names is named by the prose it shows, else by those names, instead of its first line of code.
- `marimo_execute` waits up to 30 s for a result by default (`yield_ms` now accepts 0 to 120000), so routine edits and checks return their result directly instead of a background handle.
- A background run's completion reaches a busy agent before its next step (Pi steering) instead of as a follow-up after its turn ends, and only when the run failed, hit new notebook errors or blocked cells, or printed something beyond marimo's own "created and ran cell" confirmations. A plain success is dropped once the agent reads it with `marimo_execution` or runs more code in that notebook, and otherwise arrives when the agent finishes its turn.

## 0.8.7

- The agent uses `marimo_execute` by default: a bash `execute-code.sh` or `marimo pair execute` call at a notebook Pi already follows is not run, and the agent is told to run the same code with `marimo_execute`. Calls at notebooks not followed yet (discovering or attaching a server) still run.

## 0.8.6

- `marimo_execute` works on marimo 0.25.2: it passes `marimo pair execute` the stable session id marimo 0.25.2 reports (`sess-…`), not the page's socket id, which that CLI rejects with "No session", so every execution ended as "outcome unknown".
- Without Nerd Font icons (`view.icons: false`), the "changed by agent" chip is `±` instead of `✦`, which common monospace fonts such as JetBrains Mono lack.

## 0.8.5

- 0.8.4 was not published (its release check failed). Pi starts about 0.4 s faster with pi-marimo: its modules import each other by their `.ts` paths (Pi's loader resolved every `.js` specifier by failing first), and the Neovim client and shiki load on first use.

## 0.8.4

- Pi starts about 0.4 s faster with pi-marimo: its modules import each other by their `.ts` paths (Pi's loader resolved every `.js` specifier by failing first), and the Neovim client and shiki load on first use.

## 0.8.3

- HTML output (`mo.md`, HTML strings, pandas tables) renders as wrapped Markdown instead of cut-off plain text, with even spacing between blocks.
- `mo.stat` cards sit side by side, callouts and admonitions get a tinted bar, prose in `hstack` columns lines up, and `<details>`, `mo.accordion` and `mo.ui.tabs` are sections that Enter or a click opens and closes.
- Tables draw their header and alternate rows as two dedicated full-row bands instead of reusing selection and code colors, dim zeros in numeric columns, and HTML tables report their full row count.

## 0.8.2

- The state block's header no longer says earlier copies are removed; the newest copy supersedes earlier ones.

## 0.8.1

- The notebook state block is now a hidden session message added after your prompt, instead of a request-only block replaced every prompt. Replacing it changed earlier parts of every request, so each prompt re-billed the whole conversation (and tripped pi-cache-guard). Unchanged state is not repeated.

## 0.8.0

- Python warnings in a cell's detail are grouped by where they were raised: one entry per call site with its count, a short location and the message once, with the words that differ listed after it, instead of every repeat with its `warnings.warn(` line. When the cell has no error, warnings show after its output.

## 0.7.0

- Status chips are bare colored icons, without words or a background; the detail and the help legend spell them out. The outline's `•` mark for stale or edited cells is gone, since the chip shows it.

## 0.6.1

- `marimo_execute` waits up to 30s (was 5s) for its `marimo pair execute --help` check, so a busy machine no longer fails it, and a timeout now says it is transient and safe to retry instead of pointing at `execution.command`.

## 0.6.0

- `marimo_chart` gives the agent the chart's picture (up to 4 for a cell with several figures), and `show: false` lets it look without showing you, instead of saving figures to files to read them.
- When the agent changes cells and does not run them, the result of its notebook call says which, so it runs them or tells you instead of leaving stale output.
- Agents are steered to `marimo_execute` instead of the marimo-pair skill's `execute-code.sh` (tool description, a prompt rule, and a one-time note on the first bash call).
- The Lens that marimo 0.25 mounts in every code-mode scratch run no longer shows up as HTML in the agent's results.

## 0.5.1

- The view follows the running cell again on its own when the agent starts a turn or runs cells during one, after you moved away to read; it waits until you have left the keys alone for five seconds and never takes over an editor, prompt or widget. The header says `not following · f` while a run goes on without it. `view.follow` sets it: `"agent"` (default), `"always"` (any run) or `"manual"` (only `f`, as before).

## 0.5.0

- Widget changes, runs and interrupts from the Pi view no longer fail with "marimo answered 403" after the agent runs Python: watching the run no longer evicts the notebook's own session.
- The agent's changes stay marked (`c`, `d`, `u`, "agent: N new") when a background run's completion resumes the agent; only your next prompt clears them.
- `view.icons: false` drops Nerd Font icons and symbols that some fonts lack, for terminals and recordings without a Nerd Font.
- `examples/demo.py` replaces the quickstart notebook: dark charts, a headline, and table selections marked on the chart.
- `examples/testing.py` replaces the coffee notebook: the same coverage on bike-share data, with a checklist in each section.
- A scripted, reproducible demo video: `npm run demo`.

## 0.4.0

- Works with marimo's upcoming host protocol as well as 0.25.x. Notebooks are followed on marimo main, and run and interrupt go through `/api/marimo/v1` when the server publishes a host record.
- Pi attaches to host-capable notebooks as an agent: marimo shows it in the notebook footer, and notebook agent messages arrive as prompts (`pair.inbox`, `/marimo attach`).
- `u` reverts the agent's change to a cell, or deletes a cell it created, after a confirmation that names the downstream cells it affects. The diff (`d`) shows the same.
- Section view shows output above code. Cells with hidden code start folded. Hub cells no longer draw a dataflow bar through the whole outline. Help starts with navigation. The palette lists common actions first. The agent's snapshot keeps every cell up to 150.
- Mermaid downloads and is verified on first use instead of being installed, saving about 120 MB.
- New documentation site, a 60-second quickstart notebook (`examples/quickstart.py`), and Node 22.19+.

## 0.3.1

- Published from GitHub Actions with npm provenance. The coffee demo gains a roast pipeline section, a longer, slower dataflow chain for trying the run chain view.

## 0.3.0

- The outline draws the selected cell's direct inputs and dependents in a gutter, and marks the cells of the current run. `@` shows only the latest run's cells, in file order with run steps or in run order with file position (`~`, `view.chain.order`); `view.chain.follow: "wave"` shows it automatically.

## 0.2.1

- Expanded source and fenced code remain complete and scroll horizontally, with optional line numbers; Markdown prose uses the available width. Mermaid diagrams render inline or show their complete source and a reason when unavailable.
- Edit Python and eligible literal Markdown in an isolated Neovim 0.10+ buffer. Save without running, save and run, or revert explicitly; conflicting changes are not overwritten and unexpected editor exits retain an in-memory draft.
- Filter diagnostics independently of output, and display native marimo, PyMC, Rich and tqdm progress where supported. Console redraws show the current display rather than a lossless log.
- Inspect variables using marimo's supplied previews, and inspect or manage kernel packages with cancel-first, environment-aware confirmation.
- Add searchable, scrollable context-aware help, a compact contextual footer, and view/editor preferences. Transient messages preview in up to three rows, reserving four body rows when possible; F8 opens the full message read-only, with scroll controls and Esc/F8 to return. Editor and prompt drafts are retained and ordinary keys remain unchanged.

## 0.2.0

pi-marimo is its own package again (npm: `pi-marimo`), after developing inside Pi Plugins. Since 0.1:
- A notebook view: an outline beside the selected cell's detail, or stacked when narrow; docked beside the chat (`ctrl+'`, `|`, `/marimo split`) or full screen.
- Cells by title (never ids), with a status glyph, one badge, and a spinner and elapsed time while they run.
- Interactive tables through marimo's own table functions: paging, sorting, search, filters, selection, summaries, row and column cards, copy and CSV.
- Widgets driven by keyboard and mouse; live Plotly charts; inline images.
- Parts of a cell (`n`/`p`), code blocks open by default (`view.code`), editable markdown cells, `/` to find a cell.
- Run, interrupt, scratchpad, Lens marks and widgets act through Pi's own session when the browser's is gone.
