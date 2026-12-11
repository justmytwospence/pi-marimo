# Configuration

Settings live in `marimo.json`.

`marimo.json`, merged in this order: `~/.config/agents/marimo.json`, `~/.pi/agent/marimo.json`, then the project's `.agents/marimo.json` and `.pi/marimo.json`.

```json
{
  "maxNotebooks": 8,
  "context": true,
  "contextMode": "changes",
  "liveCharts": true,
  "view": {
    "code": "open", "outputs": false, "split": false, "autoSplit": true,
    "chain": { "order": "file", "follow": "manual" }, "followNotebooks": "docked",
    "lineNumbers": false, "diagnostics": "all", "showOutput": true, "icons": true,
    "editor": {
      "command": "nvim",
      "options": { "tabstop": 4, "shiftwidth": 4, "expandtab": true, "ignorecase": true, "smartcase": true, "scrolloff": 3 }
    }
  },
  "server": { "command": [] },
  "execution": { "command": [] },
  "completion": { "mode": "subscribed" },
  "pair": { "inbox": true }
}
```

| key | default | |
|---|---|---|
| `maxNotebooks` | `8` | notebooks under the working directory followed at once in auto mode (1 to 32); the ones the session opened itself come on top |
| `context` | `true` | put the notebooks' state in the agent's context |
| `contextMode` | `"changes"` | append state changes after a baseline; `"full"` sends full updates for compatibility or debugging |
| `liveCharts` | `true` | run Plotly charts live; `false` draws pictures |
| `view.code` | `"open"` | cells' code open, or `"folded"` to its first line |
| `view.outputs` | `false` | start with the whole section in the detail |
| `view.split` | `false` | open the view docked instead of full screen |
| `view.autoSplit` | `true` | dock a notebook when the agent starts running it |
| `view.chain.order` | `"file"` | the run chain's starting order: `"file"` or `"run"` |
| `view.follow` | `"agent"` | when following the running cell resumes after you move away: `"agent"` when the agent starts a turn or runs cells during one, `"always"` at any run, `"manual"` only with `f` |
| `view.followNotebooks` | `"docked"` | follow explicit agent notebook targets in the dock; `"always"` also follows in full screen, `"manual"` starts pinned in both. `J` toggles this independently of cell following |
| `view.chain.follow` | `"manual"` | `"wave"` shows the run chain when a run starts while you are following |
| `view.lineNumbers` | `false` | line numbers in source, fenced code and editor |
| `view.diagnostics` | `"all"` | `"all"`, `"errors"`, `"warnings"` or `"none"` |
| `view.showOutput` | `true` | show stdout and results; independent of diagnostics and `view.outputs` |
| `view.icons` | `true` | Nerd Font icons on status chips and diagnostics; `false` draws chips as plain symbols (◌ ✗ ⊘ ↻ ✎ ± + –), shows diagnostic labels alone and draws table checkboxes as ■/□ and newlines in values as ⏎, for fonts without those symbols |
| `view.editor.command` | `"nvim"` | Neovim executable as one nonempty string, not a shell command |
| `view.editor.options` | see above | native allowlist only: `tabstop` and `shiftwidth` integers 1–16, `scrolloff` 0–20, and booleans `expandtab`, `ignorecase`, `smartcase` |
| `server.command` | `[]` | how Pi starts marimo; empty means the notebook's project marimo (`uv run marimo` at the nearest `uv.lock` above the notebook, else that project's `.venv/bin/marimo`), else `marimo` on the PATH. A marimo older than 0.26 is refused before it starts |
| `execution.command` | `[]` | argv prefix for official CLI execution; empty reuses a Pi-owned server's command/directory, then the server-command fallback |
| `pair.inbox` | `true` | attach to each notebook as an agent and turn notebook agent messages into prompts |
| `completion.mode` | `"subscribed"` | `"subscribed"`, `"all"` or `"off"`; changed on session start/reload, without stopping computation |

Live line-number, diagnostics and output toggles last for the Pi session and do not write the config file. `view.outputs` selects section view; it does not control output visibility. Invalid semantic settings use defaults and generate an aggregated warning; wrong-type values ignored during config merging remain silent.

`MARIMO_TOKEN` is sent to token-protected servers.
