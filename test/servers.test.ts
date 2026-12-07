import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, test } from "vitest";
import { OwnServers, checkMarimoVersion, findNotebookFiles, serverCommand } from "../src/servers.js";
import { executionCommand } from "../src/index.js";

const fake = fileURLToPath(new URL("./fixtures/fake-marimo.mjs", import.meta.url));
const servers = new OwnServers();
afterAll(() => servers.stopAll());

test("the marimo command: as configured, else uv in a uv project, else marimo", () => {
  expect(serverCommand(["uvx", "marimo", 3], "/p", () => true)).toEqual(["uvx", "marimo"]);
  expect(serverCommand([], "/p", (p) => p === "/p/uv.lock")).toEqual(["uv", "run", "marimo"]);
  expect(serverCommand([], "/p", () => false)).toEqual(["marimo"]);
});

test("the marimo command is the notebook's project's, looking up from its directory, before the PATH's", () => {
  const has = (...paths: string[]) => (p: string) => paths.includes(p);
  // A worktree notebook without a project of its own uses the enclosing checkout's .venv.
  expect(serverCommand([], "/p/.worktrees/w/nb", has("/p/.venv/bin/marimo"), "/p")).toEqual(["/p/.venv/bin/marimo"]);
  // uv runs from Pi's directory, so a project elsewhere is named.
  expect(serverCommand([], "/p/nb", has("/p/uv.lock"), "/p")).toEqual(["uv", "run", "marimo"]);
  expect(serverCommand([], "/p/nb", has("/p/uv.lock"), "/elsewhere")).toEqual(["uv", "run", "--project", "/p", "marimo"]);
  // The nearest project wins.
  expect(serverCommand([], "/p/sub/nb", has("/p/sub/uv.lock", "/p/.venv/bin/marimo"), "/p")).toEqual(["uv", "run", "--project", "/p/sub", "marimo"]);
  expect(serverCommand([], "/p/sub/nb", has("/p/sub/.venv/bin/marimo", "/p/uv.lock"), "/p")).toEqual(["/p/sub/.venv/bin/marimo"]);
  expect(serverCommand([], "/p/sub", has("/p/.venv/Scripts/marimo.exe"))).toEqual(["/p/.venv/Scripts/marimo.exe"]);
  expect(serverCommand(["uvx", "marimo"], "/p/nb", has("/p/.venv/bin/marimo"))).toEqual(["uvx", "marimo"]);
  expect(serverCommand([], "/p/nb", () => false)).toEqual(["marimo"]);
});

test("a marimo older than 0.26 is refused by name before a server starts", async () => {
  const old = async () => "0.25.2\n";
  await expect(checkMarimoVersion(["marimo"], "/old", old)).rejects.toThrow("marimo is marimo 0.25.2, but pi-marimo needs 0.26 or later");
  // A refusal is not remembered: upgrading fixes it without restarting Pi.
  await expect(checkMarimoVersion(["marimo"], "/old", async () => "0.26.1")).resolves.toBeUndefined();
  let runs = 0;
  const counted = async () => { runs++; return "marimo 1.0.0"; };
  await checkMarimoVersion(["m"], "/new", counted);
  await checkMarimoVersion(["m"], "/new", counted);
  expect(runs).toBe(1);
  await expect(checkMarimoVersion(["unreadable"], "/x", async () => "dev build")).resolves.toBeUndefined();
  await expect(checkMarimoVersion(["missing"], "/x", async () => { throw new Error("ENOENT"); })).rejects.toThrow("could not run missing --version: ENOENT");
});

test("the version check runs the command itself", async () => {
  const command = [process.execPath, fake];
  process.env.FAKE_MARIMO_VERSION = "0.25.2";
  try {
    await expect(checkMarimoVersion(command, tmpdir())).rejects.toThrow("is marimo 0.25.2");
  } finally {
    delete process.env.FAKE_MARIMO_VERSION;
  }
  await expect(checkMarimoVersion(command, tmpdir())).resolves.toBeUndefined();
});

test("execution command precedence preserves the server's startup project without changing explicit overrides", () => {
  const config = { execution: { command: [] as string[] }, server: { command: ["uvx", "marimo"] } };
  const server = { command: ["uv", "run", "marimo"], cwd: "/server-project" };
  expect(executionCommand(config, "/pi-project", server)).toEqual({ command: ["uv", "run", "marimo"], cwd: "/server-project" });
  config.execution.command = ["python", "-m", "marimo"];
  const explicit = executionCommand(config, "/pi-project", server);
  expect(explicit).toEqual({ command: ["python", "-m", "marimo"], cwd: "/pi-project" });
  explicit.command.push("not shared");
  expect(config.execution.command).toEqual(["python", "-m", "marimo"]);
  config.execution.command = [];
  expect(executionCommand(config, "/pi-project")).toEqual({ command: ["uvx", "marimo"], cwd: "/pi-project" });
  expect(executionCommand(config, "/pi-project", {})).toEqual({ command: ["uvx", "marimo"], cwd: "/pi-project" });
});

test("a server Pi starts answers on its port, and stops when asked", async () => {
  const command = [process.execPath, fake];
  const server = await servers.start({ command, file: "/w/nb.py", cwd: tmpdir(), timeoutMs: 10_000 });
  command.push("not inherited by execution clients");
  expect(server.command).toEqual([process.execPath, fake]);
  expect(server.cwd).toBe(tmpdir());
  expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
  expect((await fetch(`${server.url}/health`)).ok).toBe(true);
  expect(servers.find(server.url.replace("127.0.0.1", "localhost"))).toBe(server);
  expect(servers.byFile("/w/nb.py")).toBe(server);
  expect(servers.stop(server.url)).toBe(true);
  expect(servers.list()).toEqual([]);
  for (let i = 0; i < 40; i++) {
    try { await fetch(`${server.url}/health`, { signal: AbortSignal.timeout(200) }); } catch { return; }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the server is still up");
});

test("a server that exits says why", async () => {
  await expect(servers.start({ command: [process.execPath, fake, "--fail"], file: "/w/nb.py", cwd: tmpdir(), timeoutMs: 10_000 })).rejects.toThrow(/marimo exited \(exit 3\): boom: no notebook/u);
  await expect(servers.start({ command: ["/no/such/marimo"], file: "/w/nb.py", cwd: tmpdir(), timeoutMs: 10_000 })).rejects.toThrow(/could not run \/no\/such\/marimo/u);
});

test("the notebooks under a directory, outside environments and hidden directories", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-marimo-find-"));
  const nb = "import marimo\n\napp = marimo.App()\n";
  mkdirSync(join(dir, "notebooks"));
  mkdirSync(join(dir, ".venv", "lib"), { recursive: true });
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "notebooks", "fit.py"), nb);
  writeFileSync(join(dir, "prep.py"), nb);
  writeFileSync(join(dir, "util.py"), "x = 1\n");
  writeFileSync(join(dir, ".venv", "lib", "nb.py"), nb);
  writeFileSync(join(dir, "node_modules", "nb.py"), nb);
  expect(await findNotebookFiles(dir)).toEqual(["notebooks/fit.py", "prep.py"]);
});
