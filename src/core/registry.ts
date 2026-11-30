// Find running marimo servers and the notebooks open on them.
//
// Servers started with --no-token register a JSON file under
// $XDG_STATE_HOME/marimo/servers (marimo/_server/server_registry.py). A
// token-protected server is reached with MARIMO_TOKEN.

import { type Io, normalize } from "./io.ts";

export interface NotebookSession {
  url: string;
  sessionId: string;
  path: string;
  /** marimo main: the notebook's id in the host API. */
  notebookId?: string;
  /** marimo 0.25.2 and later: the stable session id `marimo pair execute --session` takes, which differs from the WebSocket's. */
  pairSessionId?: string;
}

export function authHeaders(token?: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function hostFor(host: unknown): string {
  if (typeof host !== "string" || host === "" || host === "0.0.0.0") return "127.0.0.1";
  if (host === "::") return "[::1]";
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** Base URLs of the registered servers. */
export async function serverUrls(io: Io): Promise<string[]> {
  const urls: string[] = [];
  for (const raw of await io.registryEntries()) {
    const entry = (raw ?? {}) as Record<string, unknown>;
    if (typeof entry.port !== "number") continue;
    const base = typeof entry.base_url === "string" ? entry.base_url.replace(/\/$/, "") : "";
    urls.push(`http://${hostFor(entry.host)}:${entry.port}${base}`);
  }
  return urls;
}

export const OBSERVER_LOOKUP_UNAVAILABLE = "Cannot safely observe this notebook: session lookup unavailable or target changed.";
const MULTIPLE_HOLDERS = "Cannot safely observe this notebook: multiple kernels hold the same file; refusing to reuse an editor connection ID.";

export async function listSessions(io: Io, url: string, token?: string, options: { strict?: boolean } = {}): Promise<NotebookSession[]> {
  return (await readSessions(io, url, token, options)).server.sessions;
}

async function readSessions(io: Io, url: string, token: string | undefined, options: { strict?: boolean }): Promise<{ server: ServerSessions; untitledIds: string[] }> {
  const body = await io.getJson(`${url}/api/sessions`, authHeaders(token), 2000);
  const untitledIds: string[] = [];
  if (body === null || typeof body !== "object" || (options.strict && Array.isArray(body))) {
    if (options.strict) throw new Error(OBSERVER_LOOKUP_UNAVAILABLE);
    return { server: { url, sessions: [], unavailable: true }, untitledIds };
  }
  const sessions = Object.entries(body as Record<string, Record<string, unknown> | null>).flatMap(([sessionId, info]) => {
    const path = typeof info?.path === "string" ? info.path : typeof info?.filename === "string" ? info.filename : "";
    const stable = info?.session_id;
    const untitled = info?.path === null && info.filename === null;
    if (options.strict && (!sessionId.trim()
      || (stable !== undefined && (typeof stable !== "string" || !stable.trim()))
      || (!untitled && (!path.trim() || [info?.path, info?.filename].some(field => field != null && typeof field !== "string"))))) {
      throw new Error(OBSERVER_LOOKUP_UNAVAILABLE);
    }
    if (untitled) {
      untitledIds.push(sessionId);
      if (typeof stable === "string") untitledIds.push(stable);
      return [];
    }
    if (!path) return [];
    return [{
      url, sessionId, path,
      ...(typeof info?.notebook_id === "string" ? { notebookId: info.notebook_id } : {}),
      ...(typeof stable === "string" && stable ? { pairSessionId: stable } : {}),
    }];
  });
  return { server: { url, sessions }, untitledIds };
}

type ObserverTarget = Pick<NotebookSession, "url" | "path" | "sessionId" | "pairSessionId">;

export interface ObserverConnection {
  consumerId: string;
  expectedStableSessionId?: string;
}

/** File routing is safe only for a unique holder. An editor's id would replace its consumer. */
export async function resolveObserverConnection(io: Io, target: ObserverTarget, ownId: string, token?: string): Promise<ObserverConnection> {
  let sessions: NotebookSession[];
  let untitledIds: string[];
  let holders: NotebookSession[];
  try {
    const listing = await readSessions(io, target.url, token, { strict: true });
    sessions = listing.server.sessions;
    untitledIds = listing.untitledIds;
    const canonical = async (path: string): Promise<string> => {
      if (!path.trim()) throw new Error(OBSERVER_LOOKUP_UNAVAILABLE);
      const real = await io.realpath(path);
      // Io may return the original path on failure. Check it when the host can.
      if (!real || (real === path && io.exists && !(await io.exists(path)))) throw new Error(OBSERVER_LOOKUP_UNAVAILABLE);
      return normalize(real);
    };
    const file = await canonical(target.path);
    const files = await Promise.all(sessions.map(s => canonical(s.path)));
    holders = sessions.filter((_, i) => files[i] === file);
  } catch {
    throw new Error(OBSERVER_LOOKUP_UNAVAILABLE);
  }
  if (!ownId.trim() || untitledIds.includes(ownId) || sessions.some(s => s.sessionId === ownId || s.pairSessionId === ownId)) {
    throw new Error("Cannot safely observe this notebook: observer connection ID collision.");
  }
  if (holders.length > 1) throw new Error(MULTIPLE_HOLDERS);
  const holder = holders[0];
  if (!holder || holder.sessionId !== target.sessionId || (target.pairSessionId !== undefined && holder.pairSessionId !== target.pairSessionId)) {
    throw new Error(OBSERVER_LOOKUP_UNAVAILABLE);
  }
  return { consumerId: ownId, ...(holder.pairSessionId ? { expectedStableSessionId: holder.pairSessionId } : {}) };
}

/** A running server and the notebook sessions open on it (none: nobody has the notebook open). */
export interface ServerSessions {
  url: string;
  sessions: NotebookSession[];
  /** The server did not return a session listing; this is not evidence that it is idle. */
  unavailable?: true;
}

interface ScanOptions {
  token?: string;
  extraUrls?: string[];
  strict?: boolean;
}

/** Every registered server (plus any extra server URLs) with its open sessions. */
export async function scanServers(io: Io, options: ScanOptions = {}): Promise<ServerSessions[]> {
  const urls = new Set(await serverUrls(io));
  for (const url of options.extraUrls ?? []) urls.add(url.replace(/\/$/, ""));
  return Promise.all([...urls].map(async url => (await readSessions(io, url, options.token, options)).server));
}

/** Every notebook session open on every registered server, plus any extra server URLs. */
export async function findNotebooks(io: Io, options: ScanOptions = {}): Promise<NotebookSession[]> {
  return (await scanServers(io, options)).flatMap((s) => s.sessions);
}

/** A running server whose one notebook is open in no browser: it is waiting for the user. */
export interface WaitingNotebook {
  url: string;
  path: string;
}

/**
 * The notebook a server with no sessions serves, from the file listing its home page uses
 * (`marimo edit nb.py` lists exactly that file). A server serving a directory or several files
 * has no single notebook to name, so it is not reported.
 */
export async function waitingNotebook(io: Io, url: string, token?: string): Promise<WaitingNotebook | undefined> {
  const auth = authHeaders(token);
  // marimo 0.25 also wants its server token (in the page it serves, `data-token="..."`) on this call.
  const page = await io.getText?.(`${url}/`, auth, 2000);
  const serverToken = page ? /data-token="([^"]*)"/u.exec(page)?.[1] : undefined;
  const body = await io.postJson?.(`${url}/api/home/workspace_files`, serverToken ? { ...auth, "Marimo-Server-Token": serverToken } : auth, {}, 2000);
  const files = (body as { files?: unknown } | null | undefined)?.files;
  if (!Array.isArray(files) || files.length !== 1) return undefined;
  const file = files[0] as { path?: unknown; isDirectory?: unknown; isMarimoFile?: unknown } | null;
  if (typeof file?.path !== "string" || !file.path || file.isDirectory === true || file.isMarimoFile === false) return undefined;
  return { url, path: file.path };
}
