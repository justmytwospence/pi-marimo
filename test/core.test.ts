import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { clearsAgentChanges, lastStateText } from "../src/index.js";
import { editableMarkdown, markdownCellCode, headingsFromCode, isMarkdownCell, mdLiterals } from "../src/core/markdown.js";
import { NotebookState } from "../src/core/notebook.js";
import { snapshot, snapshotSections, statusParts, shortWhere, statusText } from "../src/core/render.js";
import { SessionDecoder, SseParser } from "../src/core/sse.js";
import { normalize, within } from "../src/core/io.js";
import { parseMode } from "../src/core/watcher.js";

const attachment = { url: "http://127.0.0.1:2799", sessionId: "s1", path: "/tmp/pmt/nb.py" };

function replay(file: string, until?: (op: string, data: any) => boolean): NotebookState {
  const nb = new NotebookState();
  const parser = new SseParser();
  const decoder = new SessionDecoder();
  for (const event of parser.push(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8"))) {
    for (const message of decoder.decode(event)) {
      nb.apply(message.op, message.data);
      if (until?.(message.op, message.data)) return nb;
    }
  }
  return nb;
}

describe("markdown", () => {
  test.each([
    'mo.md("hello" + name)', 'mo.md("hello" "world")',
    'mo.md("hello")\nprint("important")', 'mo.md("hello") # comment',
    'mo.md("hello", width=10)', 'mo.md(f"{name}")', 'mo.md(value)',
    'mo.md("hello\\nworld")', 'mo.md("a\\\"b")', 'mo.md(b"bytes")',
    'mo.md("hello" # comment\n)', 'mo.md("hello\nworld")',
  ])("does not grant text editing to %s", code => {
    expect(editableMarkdown(code)).toBeUndefined();
  });
  test("text editing accepts only whole literal expressions and preserves raw body", () => {
    expect(editableMarkdown('  mo.md("hello") \n\t')).toBe("hello");
    expect(editableMarkdown('mo.md(r"hello\\nworld")')).toBe('hello\\nworld');
    expect(editableMarkdown('mo.md(r"""\n  hello  \n""")')).toBe('\n  hello  \n');
  });
  test("markdown drafts retain trailing spaces and blank lines", () => {
    const text = "hello  \n\n  ";
    expect(markdownCellCode(text)).toBe(`mo.md(r"""${text}""")`);
    expect(editableMarkdown(markdownCellCode(text))).toBe(text);
  });
  test.each([
    "", "\n\n", "  \t\nhello  \n\n  ", "# T\n\n",
    'ends in "', 'ends in ""', "ends in '", "ends in ''",
    'contains """', "contains '''", "even backslashes\\\\", "four backslashes\\\\\\\\",
  ])("raw markdown drafts remain stable across repeated saves: %j", text => {
    let code = markdownCellCode(text);
    for (let cycle = 0; cycle < 5; cycle++) {
      const draft = editableMarkdown(code);
      expect(draft).toBe(text);
      expect(markdownCellCode(draft!)).toBe(code);
      code = markdownCellCode(draft!);
    }
  });
  test("raw quoting prefers double quotes then safe single quotes", () => {
    expect(markdownCellCode("")).toBe('mo.md(r"""""")');
    expect(markdownCellCode('ends in "')).toBe(`mo.md(r'''ends in "''')`);
    expect(markdownCellCode("ends in '")).toBe(`mo.md(r"""ends in '""")`);
    expect(markdownCellCode('contains """')).toBe(`mo.md(r'''contains """''')`);
  });
  test.each([
    "odd backslash\\", "three backslashes\\\\\\", 'both """ and \'\'\'',
    '""" and terminal \'', '\'\'\' and terminal "',
    '""" and \'\'\'\n\t  \\',
  ])("unsafe raw drafts use an escaped Python string: %j", text => {
    const code = markdownCellCode(text);
    expect(code).toBe(`mo.md(${JSON.stringify(text)})`);
    expect(JSON.parse(code.slice(6, -1))).toBe(text);
    expect(editableMarkdown(code)).toBeUndefined();
  });
  test("headings come from mo.md literals, not comments or fences", () => {
    const code = [
      "# a python comment",
      'mo.md(r"""',
      "    # Data loading",
      "    Some *text*.",
      "    ```python",
      "    # not a heading",
      "    ```",
      "    ## **Model** fit ##",
      '    """)',
    ].join("\n");
    expect(headingsFromCode(code)).toEqual([{ level: 1, text: "Data loading" }, { level: 2, text: "Model fit" }]);
  });

  test("single-quoted and f-string literals", () => {
    expect(headingsFromCode('mo.md(f"## Results for {name}")')).toEqual([{ level: 2, text: "Results for {name}" }]);
    expect(mdLiterals("x = mo.md('### A \\'quoted\\' title')")).toEqual(["### A 'quoted' title"]);
  });

  test("markdown cells", () => {
    expect(isMarkdownCell('mo.md("""\n# Title\n""")')).toBe(true);
    expect(isMarkdownCell('mo.md("# Title")\nx = 1')).toBe(false);
  });
});

describe("independent progress snapshots", () => {
  const ready = (nb: NotebookState) => nb.apply("kernel-ready", { cell_ids: ["a"], codes: [""], names: ["_"] });
  const html = (count: number) => ({ channel: "output", mimetype: "text/html", data: Array.from({ length: count }, (_, i) => `<progress id="chain-${i}" value="${i + 1}" max="10"></progress>`).join("") });
  const consoleItem = (data = "fit: 2/10 [==>...]") => ({ channel: "stderr", mimetype: "text/plain", data });

  test("output replacements and console clears preserve the other source", async () => {
    const redraw = vi.fn();
    const nb = new NotebookState(redraw);
    ready(nb);
    const cell = nb.cells.get("a")!;
    const seq = nb.seq;
    expect(nb.apply("cell-op", { cell_id: "a", output: html(2), console: consoleItem() })).toBe(false);
    await nb.settled();
    expect(cell.progress).toHaveLength(3);
    expect(cell.progress?.map(task => task.id)).toEqual(["output:chain-0", "output:chain-1", expect.stringMatching(/^console:/)]);
    const consoleTasks = cell.progress!.filter(task => task.id.startsWith("console:"));
    const consoleLines = cell.console;
    nb.apply("cell-op", { cell_id: "a", output: html(1) });
    expect(cell.progress).toEqual([expect.objectContaining({ id: "output:chain-0" }), ...consoleTasks]);
    expect(cell.console).toBe(consoleLines);
    nb.apply("cell-op", { cell_id: "a", output: { channel: "output", mimetype: "text/plain", data: "result replacement" } });
    expect(cell.output?.text).toContain("result replacement");
    expect(cell.progress).toEqual(consoleTasks);
    nb.apply("cell-op", { cell_id: "a", output: html(2) });
    const output = cell.output;
    nb.apply("cell-op", { cell_id: "a", console: [] });
    expect(cell.console).toBeUndefined();
    expect(cell.output).toBe(output);
    expect(cell.progress?.map(task => task.id)).toEqual(["output:chain-0", "output:chain-1"]);
    // Completed asynchronous writes must merge with the newest output, not a captured one.
    nb.apply("cell-op", { cell_id: "a", console: consoleItem("next: 3/10 [==>...]") });
    nb.apply("cell-op", { cell_id: "a", output: html(1) });
    await nb.settled();
    expect(cell.progress).toHaveLength(2);
    expect(cell.progress?.[0]?.id).toBe("output:chain-0");
    expect(cell.progress?.[1]).toMatchObject({ completed: 3 });
    expect(redraw).toHaveBeenCalled();
    expect(nb.seq).toBe(seq);
    expect(nb.agentChanges.size).toBe(0);
    expect(snapshot([{ notebook: nb, attachment }])).not.toMatch(/result replacement|next: 3\/10/);
    nb.dispose();
  });

  test("source prefixes disambiguate identical producer IDs without mutating output tasks", async () => {
    const nb = new NotebookState();
    ready(nb);
    nb.apply("cell-op", { cell_id: "a", output: { channel: "output", mimetype: "text/html", data: '<progress id="text:0" value="1" max="10"></progress>' }, console: consoleItem() });
    await nb.settled();
    const cell = nb.cells.get("a")!;
    expect(cell.progress?.map(task => task.id)).toEqual(["output:text:0", "console:text:0"]);
    expect(cell.output?.progress?.[0]?.id).toBe("text:0");
    nb.dispose();
  });

  test("console redraw replaces its snapshot without losing multiple output chains", async () => {
    const nb = new NotebookState();
    ready(nb);
    nb.apply("cell-op", { cell_id: "a", output: html(2), console: consoleItem("A: 1/10 [==>...]\nB: 2/10 [==>...]") });
    await nb.settled();
    expect(nb.cells.get("a")?.progress).toHaveLength(4);
    nb.apply("cell-op", { cell_id: "a", console: consoleItem("\u001b[2J\u001b[HC: 3/10 [==>...]") });
    await nb.settled();
    expect(nb.cells.get("a")?.progress).toHaveLength(3);
    expect(nb.cells.get("a")?.progress?.map(task => task.completed)).toEqual([1, 2, 3]);
    nb.dispose();
  });

  test.each(["queued", "running", "clear", "delete", "kernel-ready", "reset", "dispose"])("%s invalidates pending console progress", async lifecycle => {
    const nb = new NotebookState();
    ready(nb);
    const old = nb.cells.get("a")!;
    nb.apply("cell-op", { cell_id: "a", output: html(2), console: consoleItem() });
    await nb.settled();
    nb.apply("cell-op", { cell_id: "a", console: consoleItem("\r\u001b[2Kstale: 8/10 [==>...]") });
    const pending = nb.settled();
    // Let xterm receive the write, but invalidate it before its completion callback.
    await Promise.resolve();
    if (lifecycle === "queued" || lifecycle === "running") nb.apply("cell-op", { cell_id: "a", status: lifecycle });
    else if (lifecycle === "clear") nb.apply("cell-op", { cell_id: "a", console: [] });
    else if (lifecycle === "delete") nb.apply("notebook-document-transaction", { transaction: { changes: [{ type: "delete-cell", cellId: "a" }] } });
    else if (lifecycle === "kernel-ready") ready(nb);
    else if (lifecycle === "reset") nb.reset();
    else nb.dispose();
    if (lifecycle !== "clear") {
      expect(old.progress).toEqual([]);
      if (!nb.cells.has("a")) ready(nb);
    }
    const cell = nb.cells.get("a")!;
    nb.apply("cell-op", { cell_id: "a", console: consoleItem("fresh: 4/10 [==>...]") });
    await pending;
    await nb.settled();
    expect(cell.progress?.filter(task => task.id.startsWith("console:"))).toEqual([expect.objectContaining({ completed: 4 })]);
    expect(cell.progress?.filter(task => task.id.startsWith("output:"))).toHaveLength(lifecycle === "clear" ? 2 : 0);
    expect(cell.console?.map(line => line.text).join("\n")).not.toContain("stale");
    nb.dispose();
  });
});

describe("notebook state from a recorded stream", () => {
  test("tracks the running cell and its section", () => {
    // Stop while lEQa (under "## Slow model fit") is running.
    const nb = replay("host-run.sse", (op, data) => op === "cell-op" && data.cell_id === "lEQa" && data.status === "running");
    const run = nb.running();
    expect(run?.cell.id).toBe("lEQa");
    expect(run?.section).toEqual(["Data loading", "Slow model fit"]);
    expect(nb.queued()).toBe(1);
  });

  test("after the run: errors, defs, idle", () => {
    const nb = replay("host-run.sse");
    expect(nb.running()).toBeUndefined();
    expect(nb.errors().map((c) => [c.id, c.error])).toEqual([["PKri", "ZeroDivisionError: division by zero"]]);
    expect(nb.defs.get("lEQa")).toEqual(["y"]);
    expect(nb.sectionPath("vblA")).toEqual(["Data loading"]);
  });

  test("document transactions: browser edits, creates, reorders", () => {
    const nb = replay("host-run.sse");
    nb.apply("notebook-document-transaction", {
      transaction: {
        source: "frontend",
        changes: [
          { type: "set-code", cellId: "vblA", code: "time.sleep(1)\nx = 2" },
          { type: "create-cell", cellId: "new1", code: 'mo.md("## Plots")', name: "", config: { disabled: false }, after: "lEQa" },
        ],
      },
    });
    expect(nb.order).toEqual(["Hbol", "MJUe", "vblA", "bkHC", "lEQa", "new1", "PKri"]);
    expect(nb.edited(nb.cells.get("vblA")!)).toBe(true);
    expect(nb.sectionPath("PKri")).toEqual(["Data loading", "Plots"]);
    const text = snapshot([{ notebook: nb, attachment, seenSeq: 0 }]);
    expect(text).toContain("vblA: defines x -- edited, not rerun; changed by the user in the browser");
    expect(snapshot([{ notebook: nb, attachment, seenSeq: nb.seq }])).not.toContain("changed by the user");
  });
});

describe("the browser respelling markdown cells", () => {
  // Recorded from marimo 0.25: code mode creates markdown cells, the open browser posts each one
  // back in its own form as a frontend set-code, with no one typing.
  const created = [
    ["dqNf", 'mo.md("Single line markdown.")', 'mo.md("""\nSingle line markdown.\n""")'],
    ["Urrc", 'mo.md("""\n    Indented markdown\n    second line\n""")', 'mo.md("""\nIndented markdown\nsecond line\n""")'],
    ["SKsZ", 'mo.md(\n    """\n    ## Heading\n    Text.\n    """\n)', 'mo.md("""\n## Heading\nText.\n""")'],
    ["XLKe", "mo.md(\'\'\'\nsingle quotes\n\'\'\')", 'mo.md("""\nsingle quotes\n""")'],
  ];

  test("is neither a browser edit nor an edit since the last run", () => {
    const nb = new NotebookState();
    nb.apply("kernel-ready", { cell_ids: [], codes: [], names: [], configs: [] });
    nb.apply("notebook-document-transaction", {
      transaction: { source: "code-mode", changes: created.map(([cellId, code]) => ({ type: "create-cell", cellId, code, name: "", config: {} })) },
    });
    for (const [cellId] of created) {
      nb.apply("cell-op", { cell_id: cellId, status: "running", timestamp: 1 });
      nb.apply("cell-op", { cell_id: cellId, status: "idle", timestamp: 2 });
    }
    const seen = nb.seq;
    nb.apply("notebook-document-transaction", {
      transaction: { source: "frontend", changes: created.map(([cellId, , code]) => ({ type: "set-code", cellId, code })) },
    });
    for (const [cellId, , code] of created) {
      const cell = nb.cells.get(cellId!)!;
      expect(cell.code).toBe(code);
      expect(cell.editedBy).toBe("code-mode");
      expect(nb.edited(cell)).toBe(false);
    }
    expect(nb.sectionPath("SKsZ")).toEqual(["Heading"]);
    expect(snapshot([{ notebook: nb, attachment, seenSeq: seen }])).not.toMatch(/edited|changed by the user/);
  });

  test("a real change to the markdown still counts", () => {
    const nb = new NotebookState();
    nb.apply("kernel-ready", { cell_ids: ["a"], codes: ['mo.md("Old text.")'], names: ["_"], configs: [], last_executed_code: { a: 'mo.md("Old text.")' } });
    nb.apply("notebook-document-transaction", { transaction: { source: "frontend", changes: [{ type: "set-code", cellId: "a", code: 'mo.md("""\nNew text.\n""")' }] } });
    const cell = nb.cells.get("a")!;
    expect(cell.editedBy).toBe("frontend");
    expect(nb.edited(cell)).toBe(true);
  });

  test("an edit marimo 0.26 labels as host (the browser's) counts as the user's", () => {
    const nb = new NotebookState();
    nb.apply("kernel-ready", { cell_ids: ["a"], codes: ["x = 1"], names: ["_"], configs: [], last_executed_code: { a: "x = 1" } });
    nb.apply("notebook-document-transaction", { transaction: { source: "host", changes: [{ type: "set-code", cellId: "a", code: "x = 2" }] } });
    expect(nb.cells.get("a")!.editedBy).toBe("frontend");
  });

  test("a reconnect after the respelling does not read as edited", () => {
    const nb = new NotebookState();
    nb.apply("kernel-ready", { cell_ids: ["a"], codes: ['mo.md("""\nText.\n""")'], names: ["_"], configs: [], last_executed_code: { a: 'mo.md("Text.")' } });
    expect(nb.edited(nb.cells.get("a")!)).toBe(false);
  });
});

describe("render", () => {
  test("status line while running", () => {
    const nb = replay("host-run.sse", (op, data) => op === "cell-op" && data.cell_id === "lEQa" && data.status === "running");
    const since = nb.running()!.since!;
    expect(statusText(statusParts(nb, attachment, "connected", since + 12_400))).toBe(
      "marimo: nb.py · :2799 · running Data loading › Slow model fit (12s) · 1 queued",
    );
    expect(statusText(statusParts(nb, attachment, "disconnected"))).toBe("marimo: nb.py · :2799 · disconnected");
    expect(shortWhere("http://localhost:2718")).toBe(":2718");
    expect(shortWhere("https://nb.example.com/lab/")).toBe("nb.example.com/lab");
    expect(statusText(statusParts(nb, attachment, "connected", since + 1000, [{ ...attachment, path: "/w/prep.py" }, { ...attachment, path: "/w/plots.py" }]))).toBe(
      "marimo: nb.py · :2799 · running Data loading › Slow model fit (1s) · 1 queued · also prep.py, plots.py",
    );
  });

  test("status line names the first error", () => {
    const nb = replay("host-run.sse");
    expect(statusText(statusParts(nb, attachment, "connected"))).toMatch(/ · 1 error: [^·]+ \(ZeroDivisionError\)$/);
    const two = statusText({ notebook: "nb.py", connection: "connected", queued: 0, errors: 2, firstError: "Fit (KeyError)" });
    expect(two).toBe("marimo: nb.py · 2 errors: Fit (KeyError) +1");
  });

  test("snapshot outline", () => {
    const text = snapshot([{ notebook: replay("host-run.sse"), attachment }]);
    expect(text).toContain("# Data loading  [MJUe]");
    expect(text).toContain("## Slow model fit  [bkHC]");
    expect(text).toContain("  PKri: defines z -- ERROR ZeroDivisionError: division by zero");
    expect(text).toContain("Kernel: 1 cell with errors.");
  });

  test("structured snapshots preserve the original elapsed-time text exactly", () => {
    const nb = new NotebookState();
    nb.apply("kernel-ready", { cell_ids: ["a"], codes: ["rate = 1.34"], names: [], configs: [] });
    nb.apply("cell-op", { cell_id: "a", status: "running", timestamp: 1 });
    const entries = [{ notebook: nb, attachment }];
    const expected = [
      '<marimo_notebook_state notebooks="1">',
      "Live state of the marimo notebook connected to Pi, added automatically by pi-marimo (not",
      "written by the user). It is replaced with a fresh copy on every request, so trust this over older reads.",
      "Cells are listed in notebook order under their markdown headings, by cell id. Inspect or change cells",
      "through the marimo-pair skill, not by editing the .py file, passing the flags on each notebook's",
      "marimo-pair line so every call names its notebook.",
      "",
      "=== /tmp/pmt/nb.py (current; http://127.0.0.1:2799, session s1) ===",
      "marimo-pair: --url http://127.0.0.1:2799 --file /tmp/pmt/nb.py",
      "Kernel: running a.",
      "  a: rate = 1.34 -- RUNNING 1s",
      "</marimo_notebook_state>",
    ].join("\n");
    expect(snapshot(entries, { now: 2000 })).toBe(expected);
    const { header, notebooks, footer } = snapshotSections(entries, { now: 2000 });
    expect([...header, "", ...notebooks[0]!.lines, ...footer].join("\n")).toBe(expected);
    expect(notebooks[0]!.key).toBe(JSON.stringify([attachment.url, attachment.path, attachment.sessionId]));
    expect(snapshotSections([{ notebook: nb, attachment: { ...attachment, runtimeId: "cli-alias", notebookId: "registry-label" } }]).notebooks[0]!.key).toBe(notebooks[0]!.key);
    expect(snapshot(entries, { now: 3900 })).toContain("RUNNING 2s");
    expect(snapshot(entries, { now: 3900, runningTime: "started" })).toBe(expected.replace("RUNNING 1s", "RUNNING since 1970-01-01T00:00:01.000Z"));
  });

  test("a long queue is counted, not listed", () => {
    const nb = new NotebookState();
    const ids = Array.from({ length: 20 }, (_, i) => `c${i}`);
    nb.apply("kernel-ready", { cell_ids: ids, codes: ids.map((id) => `${id} = 1`), names: [], configs: [] });
    for (const id of ids.slice(1)) nb.apply("cell-op", { cell_id: id, status: "queued", timestamp: 1 });
    nb.apply("cell-op", { cell_id: "c0", status: "running", timestamp: 1 });
    const text = snapshot([{ notebook: nb, attachment }], { maxCells: 10, now: 2000 });
    expect(text).toContain("Kernel: running c0, 19 queued.");
    expect(text).not.toContain("-- queued");
    expect(text).toContain("  c0: c0 = 1 -- RUNNING 1s\n  … 19 more cells");
  });

  test("stale on most cells is said once", () => {
    const nb = new NotebookState();
    nb.apply("kernel-ready", { cell_ids: ["a", "b", "c"], codes: ["a = 1", "b = a", "c = b"], names: [], configs: [] });
    for (const id of ["a", "b"]) nb.apply("cell-op", { cell_id: id, stale_inputs: true });
    const text = snapshot([{ notebook: nb, attachment }]);
    expect(text).toContain("Kernel: 2 of 3 cells stale (inputs changed, not rerun).");
    expect(text).toContain("Live state of the marimo notebook connected to Pi, added automatically by pi-marimo (not");
    expect(text).toContain("written by the user). It is replaced with a fresh copy on every request");
    expect(text).not.toContain("-- stale");
  });

  test("several notebooks: the current one in full, the others as short outlines", () => {
    const current = replay("host-run.sse");
    const other = new NotebookState();
    other.apply("kernel-ready", {
      cell_ids: ["m1", "a", "m2", "b", "c"],
      codes: ['mo.md("# Prep")', "raw = load()", 'mo.md("### Deep detail")', "clean = fix(raw)", "z = 1 / 0"],
      names: [], configs: [],
    });
    other.apply("cell-op", { cell_id: "c", status: "idle", output: { channel: "marimo-error", data: [{ type: "exception", exception_type: "ZeroDivisionError", msg: "division by zero" }] } });
    const text = snapshot([
      { notebook: current, attachment, current: true },
      { notebook: other, attachment: { ...attachment, path: "/w/prep.py", sessionId: "s2" } },
    ]);
    expect(text).toContain('<marimo_notebook_state notebooks="2">');
    expect(text).toContain("Live state of the marimo notebooks connected to Pi, added automatically by pi-marimo (not");
    expect(text).not.toContain("open in the user's browser");
    expect(text).toContain("=== /tmp/pmt/nb.py (current; http://127.0.0.1:2799, session s1) ===");
    expect(text).toContain("  lEQa: defines y");
    const prep = text.slice(text.indexOf("=== /w/prep.py"));
    expect(prep).toContain("(also followed; http://127.0.0.1:2799, session s2) ===\nmarimo-pair: --url http://127.0.0.1:2799 --file /w/prep.py\nKernel: 1 cell with errors.\n# Prep  [m1]\n  … 2 more cells\n  c: z = 1 / 0 -- ERROR ZeroDivisionError: division by zero");
    expect(prep).not.toContain("Deep detail");
    // Marked full, it lists every cell and heading too, and the block says each is in full.
    const both = snapshot([
      { notebook: current, attachment, current: true },
      { notebook: other, attachment: { ...attachment, path: "/w/prep.py", sessionId: "s2" }, full: true },
    ]);
    expect(both).toContain("each is shown in full");
    expect(both).toContain("  a: raw = load()");
    expect(both).toContain("### Deep detail");
  });

  test("marimo-pair flags for a notebook, quoted when the shell needs it, and the note for an ambiguous call", async () => {
    const { pairFlags, ambiguityNote } = await import("../src/core/render.js");
    expect(pairFlags({ url: "http://127.0.0.1:2718", sessionId: "s1", path: "/w/fit.py" })).toBe("--url http://127.0.0.1:2718 --file /w/fit.py");
    expect(pairFlags({ url: "http://127.0.0.1:2718", sessionId: "s1", path: "/w/my nb's.py" })).toBe("--url http://127.0.0.1:2718 --file '/w/my nb'\\''s.py'");
    const note = ambiguityNote([{ url: "http://h:1", sessionId: "a", path: "/w/a.py" }, { url: "http://h:1", sessionId: "b", path: "/w/b.py" }]);
    expect(note).toMatch(/^pi-marimo: a marimo-pair call here could mean any of 2 followed notebooks/u);
    expect(note).toContain("  b.py: --url http://h:1 --file /w/b.py");
  });

  test("large notebooks fold quiet cells", () => {
    const nb = new NotebookState();
    const ids = Array.from({ length: 80 }, (_, i) => `c${i}`);
    nb.apply("kernel-ready", { cell_ids: ids, codes: ids.map((id, i) => (i % 20 === 0 ? `mo.md("# Part ${i / 20}")` : `${id} = ${i}`)), names: [], configs: [] });
    nb.apply("cell-op", { cell_id: "c45", status: "running", timestamp: 1 });
    const text = snapshot([{ notebook: nb, attachment }], { maxCells: 40, now: 3000 });
    expect(text).toContain("# Part 2  [c40]\n  … 4 more cells\n  c45: c45 = 45 -- RUNNING 2s\n  … 14 more cells\n# Part 3");
  });
});

describe("last state block in context", () => {
  const block = (id: string, text: string, customType = "pi-marimo-state") => ({ id, type: "custom_message", customType, content: text });
  const other = (id: string) => ({ id, type: "message" });
  test("the newest block on the branch", () => {
    expect(lastStateText([])).toBeUndefined();
    const branch = [other("u1"), block("a", "A"), other("a1"), block("b", "B"), other("a2")];
    expect(lastStateText(branch)).toBe("B");
    expect(lastStateText([...branch, block("x", "X", "other")])).toBe("B");
  });
  test("compaction hides blocks it dropped", () => {
    const base = [other("u1"), block("a", "A"), other("a1"), block("b", "B"), other("a2")];
    expect(lastStateText([...base, { id: "c", type: "compaction", firstKeptEntryId: "a2" }])).toBeUndefined();
    expect(lastStateText([...base, { id: "c", type: "compaction", firstKeptEntryId: "b" }])).toBe("B");
    expect(lastStateText([...base, { id: "c", type: "compaction", firstKeptEntryId: "a2" }, block("n", "N")])).toBe("N");
  });
});

test("paths", () => {
  expect(within("/a/b/c.py", "/a")).toBe(true);
  expect(within("/a/b/c.py", "/a/")).toBe(true);
  expect(within("/ab/c.py", "/a")).toBe(false);
  expect(normalize("../x/./y.py", "/a/b")).toBe("/a/x/y.py");
});

test("modes, including the single-notebook form saved by older versions", () => {
  expect(parseMode({ kind: "pinned", path: "/a.py", url: "u" })).toEqual({ kind: "pinned", paths: ["/a.py"] });
  expect(parseMode({ kind: "pinned", paths: ["/a.py", "/b.py"] })).toEqual({ kind: "pinned", paths: ["/a.py", "/b.py"] });
  expect(parseMode({ kind: "pinned", paths: [] })).toBeUndefined();
  expect(parseMode({ kind: "auto" })).toEqual({ kind: "auto" });
});

describe("which notebook a tool call works in", async () => {
  const { pairTargets, pairDispatchTargets } = await import("../src/core/touch.js");

  test("marimo-pair calls, as bash commands and as JSON tool input", () => {
    const bash = `cd /w && S=.agents/skills/marimo-pair/scripts; bash $S/execute-code.sh --url http://localhost:2730 - <<'PY' 2>&1 | tail -3
import marimo._code_mode as cm
PY
sleep 10; bash $S/execute-code.sh --url http://localhost:2718 --file spencer/notebooks/fit.py - <<'PY'
PY`;
    expect(pairTargets(bash)).toEqual([{ url: "http://localhost:2730" }, { url: "http://localhost:2718", file: "spencer/notebooks/fit.py" }]);
    expect(pairTargets(JSON.stringify({ command: `marimo pair execute --url "http://127.0.0.1:2718" --session s_ab12 --code-file -` }))).toEqual([
      { url: "http://127.0.0.1:2718", session: "s_ab12" },
    ]);
    expect(pairTargets(`marimo pair execute --url $URL --file="$F" -c 'x'`)).toEqual([{ unresolved: true }]);
    expect(pairTargets("ls -la")).toEqual([]);
  });

  test("marimo pair execute --notebook names a notebook by its host id", () => {
    expect(pairTargets(`marimo pair execute --url http://127.0.0.1:2718 --notebook nb-1 --code-file -`)).toEqual([{ url: "http://127.0.0.1:2718", notebook: "nb-1" }]);
    expect(pairTargets(`marimo pair execute --notebook "$ID" -c x`)).toEqual([{ unresolved: true }]);
    expect(pairDispatchTargets(`marimo pair execute --url http://h:1 --notebook=nb-2 -c x && marimo pair execute --notebook nb-3 -c y`)).toEqual([
      { url: "http://h:1", notebook: "nb-2" }, { notebook: "nb-3" },
    ]);
  });

  test("dispatches parse command positions, quoted words, wrappers and chains", () => {
    const command = `X=1 '/opt/my tools/marimo' pair execute --url 'http://host:1' --file 'a notebook.py' --code 'print("execute-code.sh --file b.py")'; echo 'execute-code.sh --file ignored' # example
uv run -- marimo pair execute --session=s1 && sh -- '/some path/execute-code.sh' --url=http://host:2 || bash execute-code.sh --file c.py | /bin/execute-code.sh --file d.py`;
    expect(pairDispatchTargets(command)).toEqual([
      { url: "http://host:1", file: "a notebook.py" }, { session: "s1" },
      { url: "http://host:2" }, { file: "c.py" }, { file: "d.py" },
    ]);
    expect(pairDispatchTargets(`execute-code.sh --code '--file b.py' --file a.py -- --session nope`)).toEqual([{ file: "a.py" }]);
    expect(pairDispatchTargets(`execute-code.sh --url '$URL' --file '\`whoami\`'`)).toEqual([{ unresolved: true }]);
    expect(pairDispatchTargets(`echo execute-code.sh --file b.py\n# marimo pair execute --file x\npython -c 'execute-code.sh --file x'\nbash -c 'execute-code.sh --file x'`)).toEqual([]);
    expect(pairDispatchTargets(`uv run execute-code.sh --file x; $S/execute-code.sh --file x`)).toEqual([]);
  });

  test.each([
    "execute-code.sh > out", "execute-code.sh < in", "execute-code.sh <<EOF\nx\nEOF",
    "execute-code.sh (x)", "execute-code.sh { x; }", "execute-code.sh `id`",
    "execute-code.sh $(id)", "execute-code.sh & echo ok", "execute-code.sh 'unterminated",
    'execute-code.sh "unterminated', "execute-code.sh trailing\\",
  ])("unsupported shell syntax rejects the whole command: %s", (suffix) => {
    expect(pairDispatchTargets(`execute-code.sh --file a.py; ${suffix}`)).toEqual([]);
  });
});

describe("the kernel hold after a turn", async () => {
  const { KernelHold } = await import("../src/core/hold.js");
  const running = () => replay("host-run.sse", (op, data) => op === "cell-op" && data.cell_id === "lEQa" && data.status === "running");
  const followed = (notebook: NotebookState, touchedAt: number, connection: "connected" | "disconnected" = "connected") =>
    [{ attachment, notebook, connection, current: true, touchedAt }];

  test("holds while a notebook the agent worked in this turn runs, then finishes", () => {
    const hold = new KernelHold();
    const nb = running();
    expect(hold.begin(1000)).toEqual({ kind: "none" });
    expect(hold.end(followed(nb, 1500), 2000)).toEqual({ kind: "held", value: "nb.py: Slow model fit" });
    expect(hold.active).toBe(true);
    expect(hold.update(followed(nb, 1500), 2500)).toEqual({ kind: "none" });
    const done = replay("host-run.sse");
    expect(hold.update(followed(done, 1500), 2000 + 75_000)).toEqual({ kind: "finished", title: "nb.py finished", body: "ran 1m15s · 1 error" });
    expect(hold.active).toBe(false);
  });

  test("no hold for a notebook the agent did not touch this turn, or a quiet one", () => {
    const hold = new KernelHold();
    hold.begin(1000);
    expect(hold.end(followed(running(), 500), 2000)).toEqual({ kind: "none" });
    hold.begin(3000);
    expect(hold.end(followed(replay("host-run.sse"), 3500), 4000)).toEqual({ kind: "none" });
    // A turn end without a seen start (an extension reloaded mid-turn) holds nothing.
    expect(hold.end(followed(running(), 3500), 5000)).toEqual({ kind: "none" });
  });

  test("paths: the held notebooks, until the hold ends", () => {
    const hold = new KernelHold();
    hold.begin(1000);
    expect(hold.paths).toEqual([]);
    hold.end(followed(running(), 1500), 2000);
    expect(hold.paths).toEqual([attachment.path]);
    hold.update(followed(replay("host-run.sse"), 1500), 3000);
    expect(hold.paths).toEqual([]);
  });

  test("a new turn releases it; a disconnect ends it as stopped", () => {
    const hold = new KernelHold();
    hold.begin(1000);
    hold.end(followed(running(), 1500), 2000);
    expect(hold.begin(3000)).toEqual({ kind: "released" });
    hold.end(followed(running(), 3500), 4000);
    expect(hold.update(followed(running(), 3500, "disconnected"), 5000)).toEqual({ kind: "finished", title: "nb.py stopped", body: "ran 1s · disconnected" });
  });
});

describe("package environment events (view-only)", () => {
  const operation = (extra: Record<string, unknown> = {}) => ({ operation_id: "op", source: "kernel", action: "install", status: { kind: "running" }, packages: { example: "running" }, logs: { example: "first\n" }, log_mode: "append", ...extra });

  test("snake_case identity, tagged statuses, package replacement and append/replace logs", () => {
    const nb = new NotebookState();
    expect(nb.apply("missing-package-alert", { packages: ["example"], isolated: true })).toBe(false);
    nb.apply("missing-package-alert", { packages: ["ruff"], source: "server", isolated: false });
    expect(nb.environment.missing.get("kernel")).toEqual({ packages: ["example"], isolated: true });
    expect(nb.environment.missing.get("server")?.packages).toEqual(["ruff"]);
    expect(nb.apply("environment-operation", operation())).toBe(false);
    nb.apply("environment-operation", operation({ packages: { other: "queued" }, logs: { example: "second\n" } }));
    expect(nb.environment.operations.get("kernel:op")).toMatchObject({ packages: { other: "queued" }, logs: { example: "first\nsecond\n" }, status: { kind: "running" } });
    nb.apply("environment-operation", operation({ status: { kind: "restart-required", reason: "Restart" }, logs: { example: "replacement" }, log_mode: "replace" }));
    expect(nb.environment.operations.get("kernel:op")?.logs.example).toBe("replacement");
    expect(nb.environment.activeMutation).toBe(false);
    expect(nb.environment.restartRequired.get("kernel")).toBe(true);
    nb.apply("environment-operation", operation({ source: "server", status: { kind: "failed", error: "No tooling" } }));
    expect(nb.environment.operations.size).toBe(2);
    expect(nb.environment.operations.get("server:op")?.status.error).toBe("No tooling");
  });

  test("reconnect snapshots replace only their source, including logs and restart state", () => {
    const nb = new NotebookState();
    nb.apply("environment-operation", operation());
    nb.apply("environment-operation", operation({ source: "server" }));
    nb.apply("environment-state", { source: "kernel", state: { restart_required: true, operations: [operation({ operation_id: "snapshot", logs: { example: "replayed" }, status: { kind: "cancelled" } })] } });
    expect([...nb.environment.operations.keys()]).toEqual(["server:op", "kernel:snapshot"]);
    nb.apply("environment-state", { source: "kernel", state: { restart_required: false, operations: [] } });
    expect(nb.environment.restartRequired.get("kernel")).toBe(false);
    expect([...nb.environment.operations.keys()]).toEqual(["server:op"]);
    nb.apply("kernel-ready", { cell_ids: [], codes: [] });
    expect(nb.environment.operations.size).toBe(0);
    expect(nb.environment.missing.size).toBe(0);
  });

  test("logs have an explicit drop notice and UTF-8 byte bound; 20 completed plus all active retained", () => {
    const nb = new NotebookState();
    nb.apply("environment-operation", operation({ logs: { example: "☃".repeat(200_000), other: "tail" } }));
    const op = nb.environment.operations.get("kernel:op")!;
    expect(op.droppedHistory).toBe(true);
    const text = nb.environment.logText(op);
    expect(text).toMatch(/^\[Earlier package operation logs dropped\]/);
    expect(text).not.toContain("\ufffd");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(256 * 1024);
    expect(text.endsWith("tail")).toBe(true);
    for (let i = 0; i < 25; i++) nb.apply("environment-operation", operation({ operation_id: `done-${i}`, status: { kind: "succeeded" } }));
    for (let i = 0; i < 30; i++) nb.apply("environment-operation", operation({ operation_id: `active-${i}` }));
    expect([...nb.environment.operations.values()].filter(o => o.status.kind !== "running")).toHaveLength(20);
    expect([...nb.environment.operations.values()].filter(o => o.status.kind === "running")).toHaveLength(31);
    expect(nb.environment.operations.has("kernel:done-0")).toBe(false);
    expect(nb.environment.operations.has("kernel:done-24")).toBe(true);
    // The oldest-created active operation has only just completed.
    nb.apply("environment-operation", operation({ status: { kind: "failed", error: "late finish" } }));
    expect(nb.environment.operations.has("kernel:op")).toBe(true);
    expect([...nb.environment.operations.values()].filter(o => o.status.kind !== "running")).toHaveLength(20);
  });
});

describe("what the view shows beyond the agent's snapshot", () => {
  const ready = (nb: NotebookState, extra: Record<string, unknown> = {}) =>
    nb.apply("kernel-ready", { cell_ids: ["a", "b", "c"], codes: ["x = 1", "y = x + 1", "z = y * x"], names: ["load", "_", "_"], ...extra });

  test("run times: from a run's start and end, and the milliseconds kernel-ready replays (not a start time)", () => {
    const nb = new NotebookState();
    ready(nb, { last_execution_time: { a: 1234, b: 1_760_000_000.5 } });
    expect(nb.cells.get("a")!.lastRunMs).toBe(1234);
    expect(nb.cells.get("b")!.lastRunMs).toBeUndefined();
    nb.apply("cell-op", { cell_id: "c", status: "running", timestamp: 100 });
    nb.apply("cell-op", { cell_id: "c", status: "idle", timestamp: 102.5 });
    expect(nb.cells.get("c")!.lastRunMs).toBe(2500);
  });

  test("the dataflow graph: what a cell uses, its parents and children; variable values pruned with their variables", () => {
    const nb = new NotebookState();
    ready(nb);
    nb.apply("variables", { variables: [{ name: "x", declared_by: ["a"], used_by: ["b", "c"] }, { name: "y", declared_by: ["b"], used_by: ["c"] }, { name: "z", declared_by: ["c"], used_by: [] }] });
    expect(nb.uses("c")).toEqual(["x", "y"]);
    expect(nb.parents("c")).toEqual(["a", "b"]);
    expect(nb.children("a")).toEqual(["b", "c"]);
    expect(nb.apply("variable-values", { variables: [{ name: "x", value: "1", datatype: "int" }, { name: "z", value: "4", datatype: "int" }] })).toBe(false);
    expect(nb.values.get("x")).toEqual({ value: "1", datatype: "int" });
    nb.apply("variables", { variables: [{ name: "x", declared_by: ["a"], used_by: [] }] });
    expect(nb.values.has("z")).toBe(false);
  });

  test("the run chain follows cell-op statuses without changing what apply reports", () => {
    const nb = new NotebookState();
    ready(nb);
    nb.cells.get("a")!.status = "queued"; // as the view marks it locally
    nb.apply("cell-op", { cell_id: "a", status: "queued", timestamp: 1 });
    nb.apply("cell-op", { cell_id: "b", status: "queued", timestamp: 1 });
    nb.apply("cell-op", { cell_id: "a", status: "running", timestamp: 2 });
    nb.apply("cell-op", { cell_id: "c", stale_inputs: true });
    nb.apply("cell-op", { cell_id: "a", status: "idle", timestamp: 3 });
    nb.apply("cell-op", { cell_id: "b", status: "running", timestamp: 4 });
    nb.apply("cell-op", { cell_id: "b", status: "idle", timestamp: 5 });
    const chain = nb.chain.current!;
    expect(chain.members).toEqual(["a", "b"]);
    expect([...chain.steps]).toEqual([["a", 1], ["b", 2]]);
    expect(chain.endedAt).toBe(5000);
    expect(nb.apply("cell-op", { cell_id: "a", status: "idle", timestamp: 6 })).toBe(false);
    const n2 = new NotebookState();
    ready(n2);
    n2.apply("cell-op", { cell_id: "a", status: "queued", timestamp: 1 });
    n2.apply("cell-op", { cell_id: "c", stale_inputs: true });
    expect([...n2.chain.current!.stale]).toEqual(["c"]);
  });

  test("the agent's code-mode changes since the last prompt, live only; browser edits are not the agent's", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const nb = new NotebookState();
      ready(nb);
      // The replay on connect is history.
      nb.apply("notebook-document-transaction", { transaction: { source: "code-mode", changes: [{ type: "set-code", cellId: "a", code: "x = 0" }] } });
      expect(nb.agentChanges.size).toBe(0);
      vi.setSystemTime(1_005_000);
      const tx = (changes: unknown[], source = "code-mode") => nb.apply("notebook-document-transaction", { transaction: { source, changes } });
      tx([{ type: "set-code", cellId: "b", code: "y = x + 2" }]);
      tx([{ type: "set-code", cellId: "b", code: "y = x + 3" }]);
      expect(nb.agentChanges.get("b")).toMatchObject({ kind: "edited", before: "y = x + 1" });
      tx([{ type: "create-cell", cellId: "n", code: "w = 1", after: "c" }]);
      expect(nb.agentChanges.get("n")).toMatchObject({ kind: "created", before: "" });
      tx([{ type: "delete-cell", cellId: "n" }]);
      expect(nb.agentChanges.has("n")).toBe(false);
      tx([{ type: "delete-cell", cellId: "c" }]);
      expect(nb.agentChanges.get("c")).toMatchObject({ kind: "deleted", before: "z = y * x", name: "_" });
      tx([{ type: "set-code", cellId: "a", code: "x = 5" }], "frontend");
      expect(nb.agentChanges.has("a")).toBe(false);
      // A reconnect keeps them; the user's next prompt clears them.
      ready(nb);
      expect(nb.agentChanges.size).toBe(2);
      nb.markPrompt();
      expect(nb.agentChanges.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  test("a completion follow-up keeps the agent's changes; a prompt clears them", () => {
    expect(clearsAgentChanges(undefined)).toBe(true);
    expect(clearsAgentChanges({})).toBe(true);
    expect(clearsAgentChanges({ messageType: "user" })).toBe(true);
    expect(clearsAgentChanges({ messageType: "custom", message: { customType: "other" } })).toBe(true);
    expect(clearsAgentChanges({ messageType: "custom", message: { customType: "pi-marimo-completion" } })).toBe(false);
  });

  test("widget values: kernel-ready's, then the user's from Pi, dropped when their cell runs again", () => {
    const nb = new NotebookState();
    ready(nb, { ui_values: { "a-0": 4 } });
    expect(nb.uiValues.get("a-0")).toBe(4);
    nb.setUserValue("a", "a-0", "n", 7);
    expect(nb.uiValues.get("a-0")).toBe(7);
    const text = snapshot([{ notebook: nb, attachment }]);
    expect(text).toContain('the user set "n" to 7 from Pi');
    nb.apply("cell-op", { cell_id: "a", status: "running", timestamp: 1 });
    expect(nb.uiValues.has("a-0")).toBe(false);
    nb.setUserValue("a", "a-1", "", true);
    nb.apply("remove-ui-elements", { cell_id: "a" });
    expect(nb.uiValues.has("a-1")).toBe(false);
    nb.markPrompt();
    expect(snapshot([{ notebook: nb, attachment }])).not.toContain("the user set");
  });
});

describe("notebook model additions", () => {
  test("hideCode comes from kernel-ready configs and create-cell", () => {
    const nb = new NotebookState();
    nb.apply("kernel-ready", { cell_ids: ["a", "b"], codes: ["1", "2"], names: ["", ""], configs: [{ hide_code: true }, {}] });
    expect(nb.cells.get("a")!.hideCode).toBe(true);
    expect(nb.cells.get("b")!.hideCode).toBe(false);
    nb.apply("notebook-document-transaction", { transaction: { source: "kernel", changes: [{ type: "create-cell", cellId: "c", code: "3", config: { hide_code: true } }] } });
    expect(nb.cells.get("c")!.hideCode).toBe(true);
  });
  test("descendants are the transitive users, in notebook order", () => {
    const nb = new NotebookState();
    nb.apply("kernel-ready", { cell_ids: ["a", "b", "c", "d"], codes: ["x=1", "y=x", "z=y", "w=1"], names: ["", "", "", ""] });
    nb.apply("variables", { variables: [{ name: "x", declared_by: ["a"], used_by: ["b"] }, { name: "y", declared_by: ["b"], used_by: ["c"] }, { name: "z", declared_by: ["c"], used_by: [] }, { name: "w", declared_by: ["d"], used_by: [] }] });
    expect(nb.descendants("a")).toEqual(["b", "c"]);
    expect(nb.descendants("c")).toEqual([]);
  });
  test("a snapshot lists every cell up to 150", () => {
    const nb = new NotebookState();
    const ids = Array.from({ length: 100 }, (_, i) => `c${i}`);
    nb.apply("kernel-ready", { cell_ids: ids, codes: ids.map((_, i) => `v${i} = ${i}`), names: ids.map(() => "") });
    const text = snapshot([{ notebook: nb, attachment }]);
    expect(text).not.toContain("more cell");
    expect(text).toContain("c99");
  });
});

describe("unrunAgentCells", () => {
  test("lists the agent's created and edited cells whose code has not run, in notebook order", () => {
    const nb = new NotebookState();
    nb.apply("kernel-ready", { cell_ids: ["a", "b", "c", "d", "e"], codes: ["a=1", "b=2", "c=3", "d=4", "e=5"], names: ["_", "_", "_", "_", "_"] });
    const at = Date.now();
    nb.agentChanges.set("e", { kind: "created", before: "", at });
    nb.agentChanges.set("a", { kind: "edited", before: "x", at });
    nb.cells.get("a")!.lastRunCode = "a=0";
    nb.agentChanges.set("b", { kind: "edited", before: "x", at });
    nb.cells.get("b")!.lastRunCode = "b=2";
    nb.agentChanges.set("c", { kind: "edited", before: "x", at });
    nb.cells.get("c")!.status = "queued";
    nb.agentChanges.set("d", { kind: "moved", before: "d=4", at });
    expect(nb.unrunAgentCells().map((c) => c.id)).toEqual(["a", "e"]);
  });
});
