// Integration at Pi's provider boundary. Fake streams capture TranscriptContext;
// they do not test the real Anthropic/OpenAI wire serializers or backend cache hits.
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  contentText, fauxAssistantMessage, fauxProvider, fauxToolCall,
  InMemoryCredentialStore, InMemoryModelsStore, type AssistantMessage, type ToolResultMessage, type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionFactory, type SessionBeforeCompactEvent, type SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import piMarimo from "../src/index.js";
import { ExecutionHost } from "../src/core/execution.js";
import type { Cancellable, Io, StreamEnd } from "../src/core/io.js";
import { STATE_TAG } from "../src/core/render.js";

const boundary = vi.hoisted(() => ({
  io: undefined as Io | undefined,
  host: undefined as ExecutionHost | undefined,
}));
vi.mock("../src/core/node-io.js", () => ({ nodeIo: () => boundary.io! }));
vi.mock("../src/core/execution.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/core/execution.js")>(),
  ownExecutions: () => boundary.host!,
}));

const PORT = 2799;
const HEAD = "Calibrated samples\n" + "a".repeat(2_100);
const SAMPLE = "sample-47 = 0.013 μM (🧪)";
const TAIL = "b".repeat(4_100) + "\nEnd of calibration\n";
const STDOUT = HEAD + SAMPLE + TAIL;

function notebookServer(primary: string, secondary: string) {
  const feeds = new Map<string, (text: string) => void>();
  let sessions = { "analysis-kernel": { path: primary } } as Record<string, { path: string }>;
  const event = (op: string, data: object) => `data: ${JSON.stringify({ op, data })}\n\n`;
  const io: Io = {
    registryEntries: async () => [{ port: PORT, host: "127.0.0.1" }],
    getJson: async url => url.endsWith("/api/sessions") ? sessions : undefined,
    realpath: async path => path,
    stream(url, _headers, feed): Cancellable<StreamEnd> {
      const file = new URL(url).searchParams.get("file")!;
      feeds.set(file, feed);
      const ids = Array.from({ length: 30 }, (_, i) => `cell_${i}`);
      const codes = ids.map((id, i) => `${file === primary ? "analysis" : "validation"}_${id} = ${i}`);
      feed(event("kernel-ready", { cell_ids: ids, codes }));
      let finish!: (end: StreamEnd) => void;
      const done = new Promise<StreamEnd>(resolve => { finish = resolve; });
      return { done, cancel: () => { feeds.delete(file); finish({ ok: true }); } };
    },
    sleep(ms) {
      let cancel!: () => void;
      const done = new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(ms, 25));
        cancel = () => { clearTimeout(timer); resolve(); };
      });
      return { done, cancel };
    },
  };
  return {
    io,
    edit() {
      const feed = feeds.get(primary);
      if (!feed) throw new Error("The analysis notebook is not followed");
      feed(event("notebook-document-transaction", {
        transaction: { source: "frontend", changes: [{ type: "set-code", cellId: "cell_15", code: "analysis_cell_15 = 42" }] },
      }));
    },
    markStale() {
      const feed = feeds.get(primary);
      if (!feed) throw new Error("The analysis notebook is not followed");
      feed(event("cell-op", { cell_id: "cell_15", stale_inputs: true }));
    },
    async switchTarget() {
      sessions = { "validation-kernel": { path: secondary } };
      // A prompt sees the watcher's last observed state, not an unobserved server change.
      await vi.waitFor(() => expect(feeds.has(secondary)).toBe(true));
    },
  };
}

function executionHost() {
  const submissions: { args: readonly string[]; code: string }[] = [];
  const host = new ExecutionHost({
    observerFactory: () => ({ start() {}, stop() {}, snapshot: () => ({ connection: "connected" }) }),
    spawn(_command, args) {
      const child = Object.assign(new EventEmitter(), { pid: 123, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      const finish = (output: string) => {
        child.stdout.end(output);
        child.stderr.end();
        child.emit("close", 0, null);
      };
      if (args?.includes("--help")) {
        queueMicrotask(() => finish("--url --session --code-file --stream\n"));
      } else {
        let code = "";
        child.stdin.setEncoding("utf8").on("data", chunk => { code += chunk; });
        child.stdin.once("finish", () => {
          submissions.push({ args: args ?? [], code });
          finish(STDOUT);
        });
      }
      return child as unknown as ChildProcess;
    },
  });
  return { host, submissions };
}

const stateTexts = (request: TranscriptContext) => request.messages.flatMap(message => {
  if (message.role !== "user") return [];
  const text = contentText(message.content);
  return text.startsWith(`<${STATE_TAG} `) ? [text] : [];
});

const toolResult = (request: TranscriptContext, name: string) => request.messages.findLast((message): message is ToolResultMessage =>
  message.role === "toolResult" && message.toolName === name);

// Runtime timestamps and local tool details are not model content. Keep all
// other fields, including the system prompt, tool declarations, and call IDs.
const messageBytes = (request: TranscriptContext) => request.messages.map(({ timestamp: _timestamp, ...message }) => {
  if (message.role !== "toolResult") return JSON.stringify(message);
  const { details: _details, ...modelMessage } = message;
  return JSON.stringify(modelMessage);
});

async function withContextSession(
  faux: ReturnType<typeof fauxProvider>,
  settingsManager: SettingsManager,
  extensionFactories: ExtensionFactory[],
  run: (fixture: {
    session: AgentSession;
    sessionManager: SessionManager;
    server: ReturnType<typeof notebookServer>;
    primary: string;
    host: ExecutionHost;
    submissions: ReturnType<typeof executionHost>["submissions"];
  }) => Promise<void>,
) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-marimo-context-prefix-"));
  const primary = join(cwd, "analysis.py");
  const secondary = join(cwd, "validation.py");
  const server = notebookServer(primary, secondary);
  const { host, submissions } = executionHost();
  boundary.io = server.io;
  boundary.host = host;
  vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
  vi.stubEnv("XDG_CONFIG_HOME", cwd);
  const fetch = vi.fn(async () => { throw new Error("Network is not allowed in the context-prefix test"); });
  vi.stubGlobal("fetch", fetch);

  const sessionManager = SessionManager.inMemory(cwd);
  // Restore notebooks already used in this conversation; the watcher supplies their live state.
  sessionManager.appendCustomEntry("pi-marimo", { engaged: [primary, secondary] });
  const extensionErrors: unknown[] = [];
  try {
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
      modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    });
    modelRuntime.registerNativeProvider(faux.provider);
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: cwd, settingsManager, extensionFactories, systemPrompt: "Pair on the calibration notebook.",
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd, agentDir: cwd, sessionManager, settingsManager, resourceLoader, modelRuntime,
      model: faux.getModel(), noTools: "builtin", thinkingLevel: "off",
    });
    try {
      await session.bindExtensions({ onError: error => extensionErrors.push(error) });
      await run({ session, sessionManager, server, primary, host, submissions });
      expect(extensionErrors).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
      finally { session.dispose(); }
    }
  } finally {
    host.dispose();
    boundary.io = boundary.host = undefined;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  }
}

test.each([
  { provider: "anthropic", api: "anthropic-messages", id: "claude-prefix-test" },
  { provider: "openai", api: "openai-responses", id: "gpt-prefix-test" },
])("$provider requests append notebook changes and evidence without rewriting earlier messages", async ({ provider, api, id }) => {
  const faux = fauxProvider({ provider, api, models: [{ id }] });
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
  const requests: TranscriptContext[] = [];
  await withContextSession(faux, settings, [piMarimo], async ({ session, server, submissions }) => {
    expect(session.model).toMatchObject({ provider, api, id });
    const prompt = async (text: string, call?: AssistantMessage): Promise<TranscriptContext> => {
      const start = requests.length;
      const reply = `Acknowledged: ${text}`;
      const steps = call ? [call, fauxAssistantMessage(reply)] : [fauxAssistantMessage(reply)];
      faux.setResponses(steps.map(response => (context, _options, _state, model) => {
        expect(model).toMatchObject({ provider, api, id });
        requests.push(structuredClone(context));
        return response;
      }));
      await session.prompt(text);
      expect(requests).toHaveLength(start + steps.length);
      expect(faux.getPendingResponseCount()).toBe(0);
      expect(session.getLastAssistantText()).toBe(reply);
      for (let i = Math.max(1, start); i < requests.length; i++) {
        const previous = messageBytes(requests[i - 1]!);
        const current = messageBytes(requests[i]!);
        expect(current.length).toBeGreaterThan(previous.length);
        expect(current.slice(0, previous.length), `request ${i + 1} changed the prefix of request ${i}`).toEqual(previous);
      }
      return requests.at(-1)!;
    };

    const baseline = stateTexts(await prompt("Inspect the analysis notebook."));
    expect(baseline).toHaveLength(1);
    expect(baseline[0]).toContain("analysis-kernel");
    expect(baseline[0]).toContain("analysis_cell_15 = 15");
    expect(stateTexts(await prompt("Keep that notebook in view."))).toEqual(baseline);

    server.edit();
    const code = "print(calibrated_samples)";
    const previewRequest = await prompt("Read the calibration results.", fauxAssistantMessage(
      fauxToolCall("marimo_execute", { notebook: "analysis.py", code, subscribe: false }, { id: "call_execute" }),
      { stopReason: "toolUse" },
    ));
    const changed = stateTexts(requests.at(-2)!);
    expect(changed).toHaveLength(2);
    expect(changed[1]).toContain("unchanged state remains in force");
    expect(changed[1]).toContain("-   cell_15: analysis_cell_15 = 15\n");
    expect(changed[1]).toContain("+   cell_15: analysis_cell_15 = 42");
    expect(changed[1]).not.toContain("analysis_cell_16 = 16");
    expect(stateTexts(previewRequest)).toEqual(changed);
    expect(submissions).toEqual([{ args: ["pair", "execute", "--url", `http://127.0.0.1:${PORT}`, "--session", "analysis-kernel", "--code-file", "-", "--stream"], code }]);

    const previewResult = toolResult(previewRequest, "marimo_execute");
    expect(previewResult?.isError).toBe(false);
    const preview = contentText(previewResult!.content);
    expect(preview).toContain("Calibrated samples");
    expect(preview).toContain("End of calibration");
    expect(preview).toContain("omitted from the middle");
    expect(preview).toContain("before drawing conclusions");
    expect(preview).not.toContain(SAMPLE);
    const advertised = /marimo_execution\((\{[^\n]+\})\)/u.exec(preview);
    expect(advertised).not.toBeNull();
    const retrieval = JSON.parse(advertised![1]!);
    expect(retrieval).toMatchObject({ id: expect.any(String), view: "output", stream: "stdout", offset: 0 });
    const detailRequest = await prompt("Retrieve the omitted sample.", fauxAssistantMessage(fauxToolCall("marimo_execution", {
      ...retrieval, offset: Array.from(HEAD).length, limit: Array.from(SAMPLE).length,
    }, { id: "call_detail" }), { stopReason: "toolUse" }));
    const detailResult = toolResult(detailRequest, "marimo_execution");
    expect(detailResult?.isError).toBe(false);
    expect(detailResult?.content.at(-1)).toEqual({ type: "text", text: SAMPLE });
    // Executing in the notebook acknowledged the browser edit. Only the next
    // prompt appends the removal of that note; the earlier delta stays intact.
    const acknowledged = stateTexts(requests.at(-2)!);
    expect(acknowledged).toHaveLength(3);
    expect(acknowledged[2]).toContain("-   cell_15: analysis_cell_15 = 42 -- changed by the user in the browser");
    expect(acknowledged[2]).toContain("+   cell_15: analysis_cell_15 = 42\n");
    expect(stateTexts(detailRequest)).toEqual(acknowledged);
    expect(submissions).toHaveLength(1);

    await server.switchTarget();
    const switched = stateTexts(await prompt("Continue with the validation notebook instead."));
    expect(switched).toHaveLength(4);
    expect(switched[3]).toContain(`<${STATE_TAG} notebooks="1">`);
    expect(switched[3]).toContain("validation-kernel");
    expect(switched[3]).toContain("validation_cell_15 = 15");
    expect(stateTexts(await prompt("Keep validating."))).toEqual(switched);
    expect(submissions).toHaveLength(1);
    expect(faux.state.callCount).toBe(requests.length);
  });
});

const COMPACTION_FACTS = "pi-marimo-compaction-facts";
const PRIOR_HOOK_NOTE = "Prior extension: keep the calibration uncertainty explicit.";

test.each([
  { reason: "manual", split: false, keepRecentTokens: 128 },
  { reason: "threshold", split: true, keepRecentTokens: 16 },
] as const)("$reason compaction appends notebook facts without moving Pi's cut", async ({ reason, split, keepRecentTokens }) => {
  const faux = fauxProvider({ models: [{ id: "compaction-test", contextWindow: 8192, maxTokens: 4096 }] });
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens, reserveTokens: 4096 },
    retry: { enabled: false },
    cacheWarming: "off",
  });
  const before: SessionBeforeCompactEvent["preparation"][] = [];
  const after: SessionBeforeCompactEvent["preparation"][] = [];
  const compacted: SessionCompactEvent[] = [];
  const priorHook: ExtensionFactory = pi => {
    pi.on("session_before_compact", ({ preparation }) => {
      const messages = preparation.isSplitTurn ? preparation.turnPrefixMessages : preparation.messagesToSummarize;
      messages.push({ role: "custom", customType: "prior-hook", content: PRIOR_HOOK_NOTE, display: false, timestamp: Date.now() });
      before.push(structuredClone(preparation));
    });
  };
  const observer: ExtensionFactory = pi => {
    pi.on("session_before_compact", event => { after.push(structuredClone(event.preparation)); });
    pi.on("session_compact", event => { compacted.push(event); });
  };

  await withContextSession(faux, settings, [priorHook, piMarimo, observer], async ({ session, sessionManager, server, primary, host, submissions }) => {
    const run = async (action: () => Promise<unknown>, ...responses: AssistantMessage[]) => {
      const requests: TranscriptContext[] = [];
      faux.setResponses(responses.map(response => context => {
        requests.push(structuredClone(context));
        return response;
      }));
      await action();
      expect(requests).toHaveLength(responses.length);
      expect(faux.getPendingResponseCount()).toBe(0);
      return requests;
    };
    const prompt = (text: string, ...responses: AssistantMessage[]) =>
      run(() => session.prompt(text), ...responses);
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1], id: string) =>
      fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });
    const branchIds = () => new Set(sessionManager.getBranch().map(entry => entry.id));

    const history = "Before the checkpoint: calibration values are not validated.";
    await prompt(history, call("marimo_execute", { notebook: "analysis.py", code: "print(calibrated_samples)", subscribe: false }, "call_before_compact"),
      fauxAssistantMessage("Retained the calibration output."));
    const sessionId = sessionManager.getSessionId();
    const owned = host.list(sessionId, branchIds());
    expect(owned).toHaveLength(1);
    const execution = owned[0]!;
    expect(execution).toMatchObject({ state: "succeeded", target: { canonicalPath: primary } });
    expect(submissions).toHaveLength(1);

    // Sharing a kernel or a session ID is not enough to make another run visible.
    const leaf = sessionManager.getLeafId()!;
    const siblingAnchor = sessionManager.appendCustomEntry("sibling-anchor");
    sessionManager.branch(leaf);
    const sibling = { ...execution, id: "sibling-execution", owner: { sessionId, anchorId: siblingAnchor } };
    const foreign = { ...execution, id: "foreign-execution", owner: { ...execution.owner, sessionId: "another-session" } };
    host.restore([sibling, foreign]);
    expect(host.get(sibling.owner, sibling.id)).toMatchObject({ state: "succeeded" });
    expect(host.get(foreign.owner, foreign.id)).toMatchObject({ state: "succeeded" });

    server.markStale();
    const [updated] = await prompt("Note the stale cell.", fauxAssistantMessage("Noted."));
    expect(stateTexts(updated!).at(-1)).toContain("+   cell_15: analysis_cell_15 = 15 -- stale");

    // The manual cut keeps the final user message and reply. The tighter
    // automatic cut keeps only the reply, so Pi summarizes the turn separately.
    const lastPrompt = "Checkpoint this turn. " + "Keep the assumptions explicit. ".repeat(60);
    const lastReply = split ? "Working assumptions. ".repeat(650) + "End of reply." : "End of reply.";
    const summary = fauxAssistantMessage("Calibration was discussed but not validated.");
    const turnSummary = fauxAssistantMessage("The user asked to keep the assumptions explicit.");
    let summaries: TranscriptContext[];
    if (reason === "manual") {
      await prompt(lastPrompt, fauxAssistantMessage(lastReply));
      summaries = await run(() => session.compact("Retain the open questions."), summary);
    } else {
      session.setAutoCompactionEnabled(true);
      const [, ...requests] = await prompt(lastPrompt, fauxAssistantMessage(lastReply), summary, turnSummary);
      summaries = requests;
      session.setAutoCompactionEnabled(false);
    }

    expect(before).toHaveLength(1);
    expect(after).toHaveLength(1);
    const prep = before[0]!;
    const enriched = after[0]!;
    expect(prep.isSplitTurn).toBe(split);
    const factsKey = split ? "turnPrefixMessages" : "messagesToSummarize";
    const facts = enriched[factsKey].at(-1);
    if (facts?.role !== "custom") throw new Error("Expected Pi's preparation to end with a custom notebook facts message");
    expect(enriched).toEqual({ ...prep, [factsKey]: [...prep[factsKey], facts] });
    expect(facts).toMatchObject({ customType: COMPACTION_FACTS, display: false });
    const factText = contentText(facts.content);
    expect(factText).toContain("Notebook facts observed by pi-marimo (not verified scientific results)");
    expect(factText).toContain("analysis-kernel");
    expect(factText).toContain("cell_15: analysis_cell_15 = 15 -- stale");
    expect(factText).toContain(`Execution ${execution.id}: succeeded · ${primary}`);
    expect(factText).not.toContain(sibling.id);
    expect(factText).not.toContain(foreign.id);
    expect(factText).not.toContain(SAMPLE);

    // These are the requests made by Pi's real summarizer. The facts never
    // become a chat entry and are only sent to the relevant summary request.
    const summaryInputs = summaries.map(request => request.messages.map(message => contentText(message.content)).join("\n"));
    expect(summaryInputs).toHaveLength(split ? 2 : 1);
    expect(summaryInputs[0]).toContain(history);
    const factsInput = summaryInputs.at(-1)!;
    expect(factsInput).toContain(PRIOR_HOOK_NOTE);
    expect(factsInput).toContain(factText);
    expect(factsInput.indexOf(PRIOR_HOOK_NOTE)).toBeLessThan(factsInput.indexOf(factText));
    if (split) {
      expect(summaryInputs[0]).not.toContain(factText);
      expect(summaryInputs[0]).not.toContain(PRIOR_HOOK_NOTE);
      expect(factsInput).toContain(lastPrompt);
    } else {
      expect(factsInput).toContain("Retain the open questions.");
    }

    expect(compacted).toEqual([expect.objectContaining({
      reason, fromExtension: false, willRetry: false,
      compactionEntry: expect.objectContaining({ firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore }),
    })]);
    expect(compacted[0]!.compactionEntry.summary).toContain(contentText(summary.content));
    if (split) expect(compacted[0]!.compactionEntry.summary).toContain(contentText(turnSummary.content));
    const retained = sessionManager.buildSessionProjection().messages.flatMap(message =>
      message.role === "user" || message.role === "assistant" ? [contentText(message.content)] : []);
    expect(retained).toContain(lastReply);
    if (split) expect(retained).not.toContain(lastPrompt);
    else expect(retained).toContain(lastPrompt);
    expect(retained).not.toContain(history);
    expect(sessionManager.getBranch()).not.toContainEqual(expect.objectContaining({ customType: COMPACTION_FACTS }));
    expect(sessionManager.buildContextEntries()).not.toContainEqual(expect.objectContaining({ customType: "pi-marimo-state" }));
    expect(sessionManager.buildContextEntries()).not.toContainEqual(expect.objectContaining({ id: execution.owner.anchorId }));
    expect(branchIds().has(execution.owner.anchorId)).toBe(true);
    expect(host.list(sessionId, branchIds())).toEqual(owned);

    const [resumed, retrieved] = await prompt("Continue and retrieve the held sample.", call("marimo_execution", {
      id: execution.id, view: "output", stream: "stdout", offset: Array.from(HEAD).length, limit: Array.from(SAMPLE).length,
    }, "call_after_compact"), fauxAssistantMessage("Retrieved the retained sample."));
    const state = stateTexts(resumed!);
    expect(state).toHaveLength(1);
    expect(state[0]).toContain(`<${STATE_TAG} notebooks="1">`);
    expect(state[0]).toContain("analysis_cell_15 = 15 -- stale");
    expect(state[0]).toContain("analysis_cell_16 = 16");
    expect(state[0]).not.toContain("unchanged state remains in force");
    expect(stateTexts(retrieved!)).toEqual(state);
    const result = toolResult(retrieved!, "marimo_execution");
    expect(result?.isError).toBe(false);
    expect(result?.content.at(-1)).toEqual({ type: "text", text: SAMPLE });
    expect(submissions).toHaveLength(1);
  });
});

test("manual compaction honors a prior extension's summary override", async () => {
  const faux = fauxProvider();
  const settings = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 16 }, retry: { enabled: false }, cacheWarming: "off" });
  const summary = "A prior extension takes responsibility for the checkpoint.";
  const compacted: SessionCompactEvent[] = [];
  const facts: unknown[] = [];
  const override: ExtensionFactory = pi => {
    pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
      compaction: { summary, firstKeptEntryId, tokensBefore },
    }));
  };
  const observer: ExtensionFactory = pi => {
    pi.on("session_before_compact", ({ preparation }) => {
      const messages = preparation.isSplitTurn ? preparation.turnPrefixMessages : preparation.messagesToSummarize;
      facts.push(...messages.filter(message => message.role === "custom" && message.customType === COMPACTION_FACTS));
    });
    pi.on("session_compact", event => { compacted.push(event); });
  };

  await withContextSession(faux, settings, [override, piMarimo, observer], async ({ session }) => {
    faux.setResponses([fauxAssistantMessage("Calibration needs a second pass. ".repeat(4))]);
    await session.prompt("Review the calibration.");
    expect(faux.state.callCount).toBe(1);
    expect(faux.getPendingResponseCount()).toBe(0);
    await expect(session.compact()).resolves.toMatchObject({ summary });
    expect(facts).toHaveLength(1);
    expect(compacted).toEqual([expect.objectContaining({ fromExtension: true, compactionEntry: expect.objectContaining({ summary }) })]);
    expect(faux.state.callCount).toBe(1);
  });
});
