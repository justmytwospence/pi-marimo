# Compatibility

pi-marimo needs marimo 0.26 or later, Node 22.19 or later and Pi. Charts need a terminal with Kitty graphics. Pull requests run the live tests against marimo 0.26.0; floating marimo main is an advisory weekly and manual check, and a workflow definition is not evidence of a successful run.

## How each feature talks to marimo

Every `marimo edit` writes a private host record under `hosts-v1` (a URL and a bearer token). pi-marimo uses a record only when it is private to your user, belongs to a running process and points at a loopback address, and talks to the host API at the URL it names.

| feature | marimo |
|---|---|
| find notebooks | each server's host catalog (`GET /api/marimo/v1/events`); token-protected servers are found too |
| follow a notebook | the notebook's host event stream (`/notebooks/{id}/events`), a read-only subscriber |
| start a kernel without a browser | `PUT /notebooks/{id}/runtime` |
| run cells, interrupt | host `runtime.run`, `runtime.interrupt` |
| scratchpad and edits | `POST /api/kernel/execute` with the host's bearer token, and code mode |
| `marimo_execute` | the official `marimo pair execute --notebook` CLI |
| notebook messages to Pi | host notebook events, attached as `kind=agent` |
| widgets | `/api/kernel/set_ui_element_value` |
| tables | `/api/kernel/function_call` |
| Lens | `/api/kernel/set_model_value` |

The widget, table and Lens calls have no host operation yet. pi-marimo sends them as marimo's own browser does, in the name of the notebook's host consumer (`host-<notebook id>`). On a token-protected server they need `MARIMO_TOKEN`.

## Known gaps

- Stale markers are missing: marimo's session stream no longer reports `stale_inputs`. Host freshness (`code_fingerprint`, `depends_on`) is the replacement and is on the roadmap.
- Widget values a browser set before pi-marimo connected show their initial value until they change: the host stream does not replay them.
- A Lens selection made before pi-marimo connected is not shown until the selection changes, for the same reason.
- A git build of marimo has no frontend assets, so skew-protected `/api/kernel/*` calls (widgets, tables) fail there; use a released marimo or `--no-skew-protection`.

## What would help from marimo

pi-marimo is a third-party client and uses a few things marimo marks as internal. These would let it use only supported surfaces:

1. Host-API operations for interact-tier calls (UI values, function calls such as table search, model messages), so clients need no `/api/kernel/*` or skew-token scraping.
2. The retained widget and model state in the host stream's snapshot (it is in the WebSocket's), so a client that connects late sees what a browser has set.
3. A host operation for scratch execution that streams its output over HTTP, as `/api/kernel/execute` does.
4. A versioned or changelogged code-mode surface.

## Roadmap

- Native host-protocol state: freshness, event cursors, input prompts.
- A standalone viewer that runs beside any agent.
- A half-block image fallback for terminals without Kitty graphics.
- `@cell` and `@var` mentions in Pi's editor, and output diffs across runs.
