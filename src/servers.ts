// Notebook servers Pi starts itself (`/marimo edit`, `/marimo new`), so no browser is needed even to
// begin: `marimo edit <file> --headless --no-token` on a free port. They belong to the Pi process,
// not to a session, so a /reload or a session switch keeps them; they stop when Pi exits, or with
// `/marimo stop` (or `S` twice in the notebook view). They run without a token so the widget and table
// endpoints, which want the editor's token, need none; the watcher finds them through their host record
// like any other server.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { sameServer } from "./core/touch.ts";

/** A new notebook, as marimo writes an empty one. */
export const NOTEBOOK_TEMPLATE = `import marimo

app = marimo.App()


@app.cell
def _():
    import marimo as mo
    return (mo,)


if __name__ == "__main__":
    app.run()
`;

/**
 * How to run marimo for a notebook in `from` (its directory): as configured, else the nearest
 * project's marimo, looking up from that directory: through uv where a `uv.lock` is, else the
 * project's `.venv` where it has marimo. Only then marimo on the PATH, which may be a different
 * (older) install than the project's. `cwd` is where it will run: uv is pointed at a project
 * elsewhere.
 */
export function serverCommand(configured: readonly unknown[], from: string, exists: (path: string) => boolean = existsSync, cwd = from): string[] {
  const given = configured.filter((s): s is string => typeof s === "string" && s.length > 0);
  if (given.length) return given;
  for (let dir = from, i = 0; i < 64; i++) {
    if (exists(join(dir, "uv.lock"))) return dir === cwd ? ["uv", "run", "marimo"] : ["uv", "run", "--project", dir, "marimo"];
    for (const bin of [join(dir, ".venv", "bin", "marimo"), join(dir, ".venv", "Scripts", "marimo.exe")]) if (exists(bin)) return [bin];
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return ["marimo"];
}

/** The oldest marimo pi-marimo follows: it needs the host API marimo 0.26 added. */
export const MIN_MARIMO: readonly [number, number] = [0, 26];

export type RunVersion = (command: readonly string[], cwd: string) => Promise<string>;

const runVersion: RunVersion = (command, cwd) => new Promise((resolve, reject) => {
  const [bin, ...pre] = command;
  if (!bin) { reject(new Error("no marimo command")); return; }
  execFile(bin, [...pre, "--version"], { cwd, timeout: 120_000 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
});

const checkedCommands = new Set<string>();

/**
 * Fails, naming the command and its version, when the marimo a server would start with is older
 * than pi-marimo can follow: started anyway, its notebook would never appear. A version it cannot
 * read is let through (the start then reports what goes wrong).
 */
export async function checkMarimoVersion(command: readonly string[], cwd: string, run: RunVersion = runVersion): Promise<void> {
  const key = JSON.stringify([command, cwd]);
  if (checkedCommands.has(key)) return;
  let out: string;
  try {
    out = await run(command, cwd);
  } catch (e) {
    throw new Error(`could not run ${command.join(" ")} --version: ${e instanceof Error ? e.message : String(e)}`);
  }
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/u.exec(out);
  if (m) {
    const [major, minor] = [Number(m[1]), Number(m[2])];
    if (major < MIN_MARIMO[0] || (major === MIN_MARIMO[0] && minor < MIN_MARIMO[1])) {
      throw new Error(`${command.join(" ")} is marimo ${m[0]}, but pi-marimo needs ${MIN_MARIMO.join(".")} or later; upgrade that marimo or set server.command`);
    }
  }
  checkedCommands.add(key);
}

/** A port nothing listens on now. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

export interface OwnServer {
  url: string;
  /** The notebook it serves (absolute). */
  file: string;
  /** Official marimo argv prefix and project directory used to start this server. */
  command: string[];
  cwd: string;
  port: number;
  pid: number;
  startedAt: number;
  /** Its latest output lines. */
  log: string[];
  /** How it ended, once it did. */
  exited?: string;
}

const LOG_LINES = 60;
const tail = (s: OwnServer, n = 5) => s.log.slice(-n).join(" · ") || "no output";

export class OwnServers {
  private readonly servers = new Map<string, { server: OwnServer; child: ChildProcess }>();

  list(): OwnServer[] {
    return [...this.servers.values()].map((s) => s.server);
  }

  find(url: string): OwnServer | undefined {
    return this.list().find((s) => sameServer(s.url, url));
  }

  byFile(file: string): OwnServer | undefined {
    return this.list().find((s) => s.file === file);
  }

  /** Starts marimo on the file and resolves once it answers /health. */
  async start(o: { command: string[]; file: string; cwd: string; timeoutMs?: number }): Promise<OwnServer> {
    const [bin, ...pre] = o.command;
    if (!bin) throw new Error("no marimo command");
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const child = spawn(bin, [...pre, "edit", o.file, "--headless", "--no-token", "--skip-update-check", "--port", String(port)], { cwd: o.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    child.unref();
    const server: OwnServer = { url, file: o.file, command: [...o.command], cwd: o.cwd, port, pid: child.pid ?? 0, startedAt: Date.now(), log: [] };
    let failed: Error | undefined;
    const take = (chunk: Buffer) => {
      for (const line of chunk.toString().split(/\r?\n/u)) if (line.trim()) server.log.push(line.trim());
      if (server.log.length > LOG_LINES) server.log.splice(0, server.log.length - LOG_LINES);
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.on("error", (e) => { failed = new Error(`could not run ${bin}: ${e.message}`); });
    child.on("exit", (code, signal) => {
      server.exited = signal ? `signal ${signal}` : `exit ${code}`;
      if (this.servers.get(url)?.child === child) this.servers.delete(url);
    });
    this.servers.set(url, { server, child });
    const end = Date.now() + (o.timeoutMs ?? 45_000);
    for (;;) {
      if (failed) { this.servers.delete(url); throw failed; }
      if (server.exited) { this.servers.delete(url); throw new Error(`marimo exited (${server.exited}): ${tail(server)}`); }
      try {
        const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) return server;
      } catch {
        // Not up yet.
      }
      if (Date.now() > end) {
        this.stop(url);
        throw new Error(`marimo did not start in ${Math.round((o.timeoutMs ?? 45_000) / 1000)}s: ${tail(server)}`);
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /** Stops a server Pi started (its whole process group: `uv run` passes no signal on). */
  stop(url: string): boolean {
    const known = [...this.servers].find(([u]) => sameServer(u, url));
    if (!known) return false;
    const [key, { child }] = known;
    this.servers.delete(key);
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
    }
    return true;
  }

  stopAll(): void {
    for (const url of [...this.servers.keys()]) this.stop(url);
  }
}

const KEY = Symbol.for("pi-marimo.own-servers.v1");

/** The Pi process's servers: one registry for every session and reload, stopped when Pi exits. */
export function ownServers(): OwnServers {
  const g = globalThis as Record<symbol, OwnServers | undefined>;
  let s = g[KEY];
  if (!s) {
    s = new OwnServers();
    g[KEY] = s;
    const servers = s;
    process.once("exit", () => servers.stopAll());
  }
  return s;
}

const SKIP = new Set(["node_modules", "__pycache__", "venv", "site-packages"]);

/** The marimo notebooks under a directory (three levels down, outside hidden and environment directories), relative and sorted. */
export async function findNotebookFiles(cwd: string, max = 200): Promise<string[]> {
  const found: string[] = [];
  let level: string[] = [""];
  for (let depth = 0; depth <= 3 && level.length && found.length < max; depth++) {
    const next: string[] = [];
    for (const rel of level) {
      let entries;
      try {
        entries = await readdir(join(cwd, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!e.name.startsWith(".") && !SKIP.has(e.name)) next.push(path);
        } else if (e.isFile() && e.name.endsWith(".py") && found.length < max) {
          try {
            const handle = await open(join(cwd, path), "r");
            try {
              const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0);
              if (buffer.toString("utf8", 0, bytesRead).includes("marimo.App(")) found.push(path);
            } finally {
              await handle.close();
            }
          } catch {
            // Unreadable: not a notebook we can open.
          }
        }
      }
    }
    level = next;
  }
  return found.sort();
}
