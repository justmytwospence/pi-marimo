// Acting on a notebook's kernel. Runs, interrupts and starting a kernel use marimo's host API
// (bearer token from the host record). Setting widgets, anywidget messages and UI function calls have
// no host operation in marimo 0.26 and go to /api/kernel/set_ui_element_value, /set_model_value and
// /function_call as the browser sends them: with `Marimo-Session-Id` naming a session or consumer
// (`host-<notebook id>` is the host's own), the server token that marimo checks on every API call (it
// is in the page marimo serves, `data-token="..."`) and, on a protected server, the access token.
import { randomUUID } from "node:crypto";
import { type HostRecord, findHost } from "./hosts.ts";
import { htmlToText } from "./output.ts";
import { SseParser } from "./sse.ts";

type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export function authHeaders(token?: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** A notebook on a server, as the host API names it. */
export interface KernelTarget { url: string; notebookId: string }
type HostLookup = (url: string) => Promise<HostRecord | undefined>;

const serverTokens = new Map<string, string>();

async function serverToken(url: string, auth: Record<string, string>, fetchImpl: Fetch, fresh: boolean): Promise<string> {
  const known = serverTokens.get(url);
  if (known !== undefined && !fresh) return known;
  // Never left waiting on a server that does not answer.
  const page = await fetchImpl(`${url}/`, { headers: auth, signal: AbortSignal.timeout(5_000) });
  const found = /data-token="([^"]*)"/u.exec(await page.text())?.[1] ?? "";
  serverTokens.set(url, found);
  return found;
}

/** The headers a kernel endpoint needs for the session: the access token, the session id and the server token (`fresh` refetches it). */
export async function kernelHeaders(target: { url: string; sessionId: string }, token?: string, fetchImpl: Fetch = fetch as unknown as Fetch, fresh = false): Promise<Record<string, string>> {
  const auth = authHeaders(token);
  return { ...auth, "Content-Type": "application/json", "Marimo-Session-Id": target.sessionId, "Marimo-Server-Token": await serverToken(target.url, auth, fetchImpl, fresh) };
}

/** POSTs a JSON body to one of the kernel's endpoints for the session, with marimo's token headers. */
export async function kernelPost(target: { url: string; sessionId: string }, endpoint: string, body: unknown, token?: string, fetchImpl: Fetch = fetch as unknown as Fetch): Promise<void> {
  const post = async (fresh: boolean) =>
    fetchImpl(`${target.url}/api/kernel/${endpoint}`, {
      method: "POST",
      signal: AbortSignal.timeout(15_000),
      headers: await kernelHeaders(target, token, fetchImpl, fresh),
      body: JSON.stringify(body),
    });
  let res = await post(false);
  // A restarted server has a new token.
  if (res.status === 401 || res.status === 403) res = await post(true);
  if (!res.ok) throw new Error(`marimo answered ${res.status}`);
}

/** Sends a request to marimo's host API (bearer token, idempotency key); never retried. */
export async function hostRequest(host: HostRecord, method: "POST" | "PUT", path: string, body: unknown, fetchImpl: Fetch = fetch as unknown as Fetch): Promise<void> {
  const res = await fetchImpl(`${host.url}${path}`, {
    method,
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${host.token}`, "Idempotency-Key": randomUUID(), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`marimo answered ${res.status}`);
}

const NO_HOST = "No marimo host record for this server";

async function hostFor(target: KernelTarget, hosts: HostLookup): Promise<HostRecord> {
  const host = await hosts(target.url);
  if (!host) throw new Error(NO_HOST);
  return host;
}

/** Stops whatever the notebook's kernel runs (the running cell; the queue behind it is dropped). */
export async function interruptKernel(target: KernelTarget, fetchImpl: Fetch = fetch as unknown as Fetch, hosts: HostLookup = findHost): Promise<void> {
  return hostRequest(await hostFor(target, hosts), "POST", `/notebooks/${encodeURIComponent(target.notebookId)}/runtime/interrupt`, undefined, fetchImpl);
}

/** Runs cells by id, as the browser's run button does. */
export async function runCells(target: KernelTarget, cells: Array<{ id: string }>, fetchImpl: Fetch = fetch as unknown as Fetch, hosts: HostLookup = findHost): Promise<void> {
  return hostRequest(await hostFor(target, hosts), "POST", `/notebooks/${encodeURIComponent(target.notebookId)}/runtime/runs`, { cells: cells.map((c) => ({ id: c.id })) }, fetchImpl);
}

/** Starts the notebook's kernel without a browser; cells wait until something runs them. */
export async function startRuntime(target: KernelTarget, fetchImpl: Fetch = fetch as unknown as Fetch, hosts: HostLookup = findHost): Promise<void> {
  return hostRequest(await hostFor(target, hosts), "PUT", `/notebooks/${encodeURIComponent(target.notebookId)}/runtime`, {}, fetchImpl);
}

/** Sets widgets (by object id) as moving them in the browser does; the cells that read them rerun. */
export function setUiValues(target: { url: string; sessionId: string }, objectIds: string[], values: unknown[], token?: string, fetchImpl: Fetch = fetch as unknown as Fetch): Promise<void> {
  return kernelPost(target, "set_ui_element_value", { objectIds, values }, token, fetchImpl);
}

/** Sends an anywidget a custom message (marimo-lens's commands travel this way); buffers are base64. */
export function setModelValue(target: { url: string; sessionId: string }, modelId: string, content: unknown, buffers: string[], token?: string, fetchImpl: Fetch = fetch as unknown as Fetch): Promise<void> {
  return kernelPost(target, "set_model_value", { modelId, message: { method: "custom", content }, buffers }, token, fetchImpl);
}

// --- scratchpad ---------------------------------------------------------------------------------
// Python run in a notebook's kernel without touching its cells: marimo's scratchpad, through the same
// endpoint `marimo pair execute` uses (POST /api/kernel/execute, with the host bearer and the notebook id
// as the stable session id). Cancelling the request interrupts the kernel.

export interface ScratchEvent {
  stream: "stdout" | "stderr";
  text: string;
}

export interface ScratchResult {
  success: boolean;
  output?: { mimetype: string; data: string };
}

type StreamFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; body: AsyncIterable<Uint8Array> | null; text(): Promise<string> }>;

export async function runScratch(target: KernelTarget, code: string, onEvent: (e: ScratchEvent) => void, signal?: AbortSignal, fetchImpl: StreamFetch = fetch as unknown as StreamFetch, hosts: HostLookup = findHost): Promise<ScratchResult> {
  const host = await hostFor(target, hosts);
  const res = await fetchImpl(`${target.url}/api/kernel/execute`, {
    method: "POST",
    headers: { Authorization: `Bearer ${host.token}`, "Marimo-Stable-Session-Id": target.notebookId, "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ code }),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok || !res.body) throw new Error(`marimo answered ${res.status}`);
  const parser = new SseParser();
  const decoder = new TextDecoder();
  let result: ScratchResult | undefined;
  const handle = (text: string) => {
    for (const event of parser.push(text)) {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (event.event === "stdout" || event.event === "stderr") {
        const raw = typeof data.data === "string" ? data.data : "";
        const plain = event.event === "stderr" && raw.trimStart().startsWith("<") ? htmlToText(raw) : raw;
        const lines = plain.split("\n");
        if (lines.at(-1) === "") lines.pop();
        for (const line of lines) onEvent({ stream: event.event, text: line });
      } else if (event.event === "done") {
        const output = data.output as { mimetype?: unknown; data?: unknown } | undefined;
        result = {
          success: data.success === true,
          ...(output && typeof output.mimetype === "string" && typeof output.data === "string" ? { output: { mimetype: output.mimetype, data: output.data } } : {}),
        };
      }
    }
  };
  for await (const chunk of res.body) handle(decoder.decode(chunk, { stream: true }));
  handle(decoder.decode());
  return result ?? { success: false };
}
