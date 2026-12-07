import { expect, test } from "vitest";
import { runScratch } from "../src/core/kernel.js";

const enc = new TextEncoder();
function body(chunks: string[]): AsyncIterable<Uint8Array> {
  return (async function* () { for (const c of chunks) yield enc.encode(c); })();
}

const host = { url: "http://h:3/api/marimo/v1", token: "host-tok", pid: 1, file: "f" };
const target = { url: "http://h:3", notebookId: "nb-1" };

test("the scratchpad streams what the code prints, then its result", async () => {
  const calls: Array<{ url: string; init?: any }> = [];
  const fetchImpl = async (url: string, init?: any) => {
    calls.push({ url, init });
    return {
      ok: true, status: 200, text: async () => "",
      // Events split across chunks, one cut mid-line.
      body: body([
        'event: stdout\ndata: {"data": "one\\ntw',
        'o\\n"}\n\nevent: stderr\ndata: {"data": "<span>Warn</span>ing"}\n\n',
        'event: done\ndata: {"success": true, "output": {"mimetype": "text/plain", "data": "42"}}\n\n',
      ]),
    };
  };
  const events: unknown[] = [];
  const result = await runScratch(target, "print(1)", (e) => events.push(e), undefined, fetchImpl as never, async () => host);
  expect(events).toEqual([{ stream: "stdout", text: "one" }, { stream: "stdout", text: "two" }, { stream: "stderr", text: "Warning" }]);
  expect(result).toEqual({ success: true, output: { mimetype: "text/plain", data: "42" } });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("http://h:3/api/kernel/execute");
  expect(JSON.parse(calls[0]!.init.body)).toEqual({ code: "print(1)" });
  // As `marimo pair execute` calls it: the host's bearer, and the notebook's id as the stable session id.
  expect(calls[0]!.init.headers).toEqual({ Authorization: "Bearer host-tok", "Marimo-Stable-Session-Id": "nb-1", "Content-Type": "application/json", Accept: "text/event-stream" });
});

test("a refusal throws and the request is not repeated", async () => {
  const calls: unknown[] = [];
  const refused = async (url: string) => { calls.push(url); return { ok: false, status: 401, body: null, text: async () => "" }; };
  await expect(runScratch(target, "x", () => {}, undefined, refused as never, async () => host)).rejects.toThrow("marimo answered 401");
  expect(calls).toHaveLength(1);
});

test("without a host record nothing is sent", async () => {
  const fetchImpl = async () => { throw new Error("no request expected"); };
  await expect(runScratch(target, "x", () => {}, undefined, fetchImpl as never, async () => undefined)).rejects.toThrow("No marimo host record for this server");
});
