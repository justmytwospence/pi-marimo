# Background execution and completion

Run long computations without blocking the conversation.

pi-marimo supervises the official `marimo pair execute` CLI; marimo remains responsible for Python execution and code mode. This works standalone, without pi-bg or Herdr, and requires a compatible marimo CLI (marimo 0.26 or later: `marimo pair execute --notebook`). The marimo-pair workflow still applies: inspect `help(cm)` first, use its scratchpad for exploration, and make durable notebook changes through code mode rather than editing the `.py` file.

| tool | purpose |
|---|---|
| `marimo_execute` | run Python through the official CLI; return a result within the foreground window or a background execution handle |
| `marimo_cells` | inspect observed notebook state or apply guarded source operations with explicitly selected runs |
| `marimo_watch` | subscribe to the currently observed notebook execution wave, including its queued descendants; executes no Python |
| `marimo_execution` | list execution records, inspect one result, or unsubscribe without interrupting Python |

A typical workflow is: ask Pi to start a fit, receive a subscribed execution handle, chat about something else, then hear back when the execution finishes. If Pi is answering you at the time, the notice reaches it before its next step when the run failed or printed something new; a plain success waits until Pi finishes its answer, and is dropped if Pi has meanwhile read the result or run more code in that notebook. It never overwrites your draft or interrupts the response.

Execution receipts include the ID, notebook, outcome and available diagnostics. Model-visible stdout is previewed at up to 4,000 Unicode code points (the first 1,000 and last 3,000 when longer); retained stderr and notebook errors are shown. A shortened preview gives the exact `marimo_execution` output call: inspect omitted retained results before drawing conclusions. Use Pi's configured expand/collapse action to see the retained body in the card; the hint shows your keybinding. Older messages still render after reload.

Retention remains bounded at 16 KiB and 200 lines per stream. Output omitted from a preview can be paged with `marimo_execution`; older output already discarded by retention cannot be recovered this way, and its lost-byte count is reported separately. Output paging reads retained evidence without executing Python, even while the kernel is busy. See [Commands and tools](../reference/commands.md) for the parameters.

`marimo_execute` waits up to 30 s for a result (`yield_ms`, range 0–120000) and subscribes by default; it stops waiting early when you press Esc or send a message. `yield_ms: 0` starts long work in the background at once. Short results return inline without a redundant wake-up. Long execution stays owned by pi-marimo after the tool returns or its wait is interrupted. `subscribe:false` disables continuation for that execution even in `all` mode. A busy kernel rejects additional native Python requests: use `marimo_watch` or the status tool instead of queueing an inspection behind a fit. Notebook selection must be unambiguous; the optional `url` distinguishes the same file on different servers.

The agent can open notebooks on its own: `marimo_execute` and `marimo_cells` given the path of a notebook Pi does not follow yet open it first, as `/marimo edit` would. A server already waiting for it (one the agent started, say) gets its kernel; otherwise Pi starts a server. A path that does not exist is refused, except that a `marimo_cells` apply of only creates on a new `.py` path writes an empty notebook there first, like `/marimo new`. No browser is involved.

| `completion.mode` | behavior |
|---|---|
| `subscribed` (default) | resume Pi for subscribed native executions and explicit watches; ordinary notebook exploration stays quiet |
| `all` | additionally resume Pi after observed execution waves in notebooks this session uses, including runs started in the notebook UI |
| `off` | retain execution tracking and results, but never automatically continue the agent |

Use `/marimo watch [file]` to subscribe, `/marimo executions` to inspect records, and `/marimo unwatch <id>` to stop watching. Sending chat messages, unsubscribing, dismissing a notebook row, and changing completion mode do not interrupt Python. These controls prevent future notifications; a completion Pi has already queued is not withdrawn. The existing two-press interrupt controls remain separate.

Native execution clients and subscriptions survive `/reload` and switching away from the originating Pi session. Results belong to their original session and branch; they wait there rather than waking another conversation. A full Pi process exit is different: closing the official execution client can interrupt scratch execution. This package is not a durable execution daemon, and after a restart it reports unconfirmed work as `unknown`, never silently rerunning it.

Pi observes the same kernel as the browser through a separate consumer, not by taking over its connection. If the server reports multiple kernels for the file or cannot verify a unique target, observation is refused and retried rather than risking the browser or tracking the wrong kernel. An interrupted observation can leave a wave's outcome unknown. `/marimo diagnose [notebook]` reports connection and observed cell state without executing Python; it cannot determine whether a browser painted an output. In lazy mode, saved-but-unrun source can still show old output. Do not rerun expensive cells solely to diagnose synchronization.

Passive watches require a real completion boundary, not merely a briefly idle cell list. Disconnects, session replacement, and missed completion events can make an outcome unknown; inspect the notebook before continuing in that case. Native CLI success confirms the Python request, not that every notebook cell it triggered succeeded; newly observed notebook errors are reported separately. Output tails are bounded and indicate truncation.

The CLI command is selected from `execution.command`, then a Pi-owned server's remembered command and project directory, then `server.command` with its normal fallback: the marimo of the project around the notebook (the nearest `uv.lock`, else its `.venv`), else the one on the PATH. Source goes on stdin; authentication stays in the inherited environment. Unsupported CLI capabilities fail before submitting code; pi-marimo neither installs marimo nor falls back to a private execution API.
