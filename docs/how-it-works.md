# How it works

pi-marimo subscribes to each notebook's host event stream as a read-only viewer, so it never takes the notebook over from your browser. marimo sends the notebook's cells, runs and outputs on connect; after that pi-marimo receives every cell's code, status, output and errors, the dataflow graph and the variable values. Running, interrupting and starting a kernel are host operations. Widgets, anywidget messages and table calls have no host operation yet and go to marimo's kernel endpoints, in the name of the notebook's host consumer. Servers are found through the private host record each `marimo edit` writes (`$XDG_STATE_HOME/marimo/hosts-v1`) and its catalog stream.

Limits:

- Widget values a browser set before pi-marimo connected show their initial value until they change.
- "Changed by the agent" means any code-mode change; marimo cannot tell agents apart.
- The rows and the view exist only in Pi's terminal UI.

```mermaid
flowchart LR
  subgraph marimo
    S["notebook event stream"]
    K["kernel endpoints /api/kernel/*"]
    H["host API /api/marimo/v1"]
  end
  H --> S
  S --> N[NotebookState]
  N --> V[notebook view]
  N --> C[agent context]
  N --> R[rows under the prompt]
  V -- widgets, tables, scratch --> K
  V -- run, interrupt, start kernel --> H
  P[pair inbox] -- attach as agent, messages --> H
```

## Integrations

Each is optional and talks over Pi's event bus. Native execution supervision, completion subscriptions, notebook rows and agent continuation work without any of these packages.

- [pi-bg](https://pi-plugins.vercel.app/plugins/pi-bg/): notebooks are listed in `/tasks`, and `bg_wait` can wait on `marimo:<path>` until the notebook's cells finish. A marimo server pi-bg runs is shown with its notebook's state, and stopping a marimo-pair job interrupts the cells it started. Independent services such as sleep prevention remain separate tasks; their count is not duplicated notebook work.
- [pi-subagents](https://pi-plugins.vercel.app/plugins/pi-subagents/): the notebook rows join its panel under the prompt.
- [pi-sidebar](https://pi-plugins.vercel.app/plugins/pi-sidebar/): shares the right-hand side.
- [pi-status-footer](https://pi-plugins.vercel.app/plugins/pi-status-footer/): notebook rows in the footer.
- [pi-herdr](https://pi-plugins.vercel.app/plugins/pi-herdr/): in a [Herdr](https://herdr.dev) pane, a notebook still running after the turn ends shows in the `$marimo` pane token, with a notification when it finishes.
- [pi-next-prompt](https://pi-plugins.vercel.app/plugins/pi-next-prompt/): a new Lens selection offers "Use Lens to address S1" as the next prompt.
- [pi-vim](https://pi-plugins.vercel.app/plugins/pi-vim/): vim keys in the view's prompts.
