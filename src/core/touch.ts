// Which notebooks an agent's tool call works in, read from its marimo-pair
// commands, so each agent session can keep the notebook it works in current
// even while another session (or the user) works in a different one.
//
// marimo-pair runs `execute-code.sh --url URL [--file PATH | --session ID]` or
// `marimo pair execute --url URL [--file FILE] [--session ID] [--notebook ID]`. A tool call may
// hold several (one bash command, a codemode script), in any quoting.

export interface PairTarget {
  url?: string;
  file?: string;
  session?: string;
  notebook?: string;
  /** A flag's value is a shell variable or substitution, so the target is only partly known. */
  unresolved?: boolean;
}

const CALL = /execute-code\.sh|marimo\s+pair\s+execute/g;

/** A flag's value; `$` when it is a shell variable or substitution, which cannot be resolved here. */
function flag(segment: string, name: string): string | undefined {
  const match = new RegExp(`--${name}(?:=|\\s+)(?:"([^"]+)"|'([^']+)'|([^\\s"'\\\\;|&)]+))`).exec(segment);
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value?.includes("$") ? "$" : value;
}

/** The notebooks the marimo-pair calls in a tool call's text target, in order. */
export function pairTargets(raw: string): PairTarget[] {
  // Tool input arrives as JSON too, with its quotes escaped.
  const text = raw.replace(/\\"/g, '"');
  const starts: number[] = [];
  CALL.lastIndex = 0;
  for (let m = CALL.exec(text); m; m = CALL.exec(text)) starts.push(m.index);
  return starts.map((start, i) => {
    const segment = text.slice(start, starts[i + 1] ?? text.length).split(/\n|\\n/)[0] ?? "";
    const target: PairTarget = {};
    const url = flag(segment, "url");
    const file = flag(segment, "file");
    const session = flag(segment, "session");
    const notebook = flag(segment, "notebook");
    if (url && url !== "$") target.url = url;
    if (file && file !== "$") target.file = file;
    if (session && session !== "$") target.session = session;
    if (notebook && notebook !== "$") target.notebook = notebook;
    if (url === "$" || file === "$" || session === "$" || notebook === "$") target.unresolved = true;
    return target;
  });
}

/** Parse only flat shell commands for view following; engagement uses the permissive parser above. */
export function pairDispatchTargets(command: string): PairTarget[] {
  const commands: string[][] = [];
  let words: string[] = [], word = "", started = false;
  let quote: "'" | '"' | undefined;
  const endWord = () => { if (started) words.push(word); word = ""; started = false; };
  const endCommand = () => { endWord(); if (words.length) commands.push(words); words = []; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote === "'") {
      if (c === "'") quote = undefined; else word += c;
    } else if (c === "\\") {
      if (++i >= command.length) return [];
      const next = command[i]!;
      if (quote === '"' && !'"\\$`\n'.includes(next)) word += "\\";
      if (next !== "\n") word += next;
      started = true;
    } else if (quote === '"') {
      if (c === '"') quote = undefined; else word += c;
    } else if (c === "'" || c === '"') {
      quote = c; started = true;
    } else if (c === "#" && !started) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
    } else if (c === "\n" || c === ";" || c === "|" || c === "&") {
      if (c === "&" && command[i + 1] !== "&") return [];
      if ((c === "&" || c === "|") && command[i + 1] === c) i++;
      endCommand();
    } else if ("<>(){}`".includes(c)) {
      return [];
    } else if (/\s/u.test(c)) {
      endWord();
    } else {
      word += c; started = true;
    }
  }
  if (quote) return [];
  endCommand();

  const targets: PairTarget[] = [];
  const base = (s: string) => s.slice(s.lastIndexOf("/") + 1);
  for (const argv of commands) {
    let i = 0;
    while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(argv[i]!)) i++;
    let executable = argv[i++];
    if (!executable) continue;
    if (/[$`]/u.test(executable)) continue;
    if (base(executable) === "uv" && argv[i] === "run") {
      i++;
      if (argv[i] === "--") i++;
      executable = argv[i++];
      if (!executable || base(executable) !== "marimo") continue;
    } else if (base(executable) === "bash" || base(executable) === "sh") {
      if (argv[i] === "--") i++;
      executable = argv[i++];
      if (!executable || base(executable) !== "execute-code.sh") continue;
    }
    if (!executable || /[$`]/u.test(executable)) continue;
    if (base(executable) === "marimo") {
      if (argv[i] !== "pair" || argv[i + 1] !== "execute") continue;
      i += 2;
    } else if (base(executable) !== "execute-code.sh") continue;
    const target: PairTarget = {};
    for (; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--") break;
      if (arg === "--code" || arg === "-c" || arg === "--code-file") { i++; continue; }
      const match = /^--(url|file|session|notebook)(?:=(.*))?$/u.exec(arg);
      if (!match) continue;
      const value = match[2] ?? argv[++i];
      if (value === undefined) continue;
      if (/[$`]/u.test(value)) target.unresolved = true;
      else target[match[1] as "url" | "file" | "session" | "notebook"] = value;
    }
    targets.push(target);
  }
  return targets;
}

/** One server, however it is written (localhost or 127.0.0.1, a trailing slash). */
export function sameServer(a: string, b: string): boolean {
  const norm = (u: string) => u.replace(/\/+$/, "").replace("://localhost", "://127.0.0.1").replace("://[::1]", "://127.0.0.1");
  return norm(a) === norm(b);
}
