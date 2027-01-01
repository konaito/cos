import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import { BRIEF_CHARS, briefEvent, toolDetail } from "../src/server/brief.ts";
import { loadConfig } from "../src/server/config.ts";
import { createFetch } from "../src/server/http.ts";
import { eventsPath, toolPath, type LogEvent, type PersistedBody, type StreamEvent } from "../src/shared/protocol.ts";

const LONG = "あ".repeat(5000);
const at = "2026-12-28T00:00:00.000Z";
const logged = (body: PersistedBody, seq = 1) => ({ ...body, seq, at }) as LogEvent;

describe("長い中身を省く", () => {
  test("長い出力は中身を外し、印を付ける。元のイベントは変えない", () => {
    const event = logged({ kind: "tool_result", id: "t", output: LONG, isError: true });
    expect(briefEvent(event)).toEqual({ ...event, output: "", omitted: true } as StreamEvent);
    expect(event).toHaveProperty("output", LONG);
  });

  test("入力は、入れ子の中の長い文字列だけを頭で切る", () => {
    const event = logged({ kind: "tool_call", id: "t", name: "Edit", input: { file_path: "a.ts", edits: [{ new: LONG, count: 3, flag: null }] } });
    expect(briefEvent(event)).toEqual({ ...event, input: { file_path: "a.ts", edits: [{ new: LONG.slice(0, BRIEF_CHARS), count: 3, flag: null }] }, omitted: true } as StreamEvent);
  });

  test("絵文字の途中では切らない", () => {
    const event = briefEvent(logged({ kind: "tool_call", id: "t", name: "Bash", input: { command: `${"a".repeat(BRIEF_CHARS - 1)}😀${LONG}` } }));
    expect(event).toHaveProperty("input.command", "a".repeat(BRIEF_CHARS - 1));
  });

  test.each<PersistedBody>([
    { kind: "tool_result", id: "t", output: "x".repeat(BRIEF_CHARS), isError: false },
    { kind: "tool_call", id: "t", name: "Bash", input: { command: "ls" } },
    { kind: "tool_call", id: "t", name: "Bash", input: undefined },
    { kind: "text", text: LONG },
    { kind: "job_finished", jobId: "j", botId: "b", status: "done", reply: LONG },
  ])("短い物と、開かなくても見える文はそのまま（%#）", (body) => {
    const event = logged(body);
    expect(briefEvent(event)).toBe(event);
  });

  test("全文は ID で引く。終わっていない操作には出力が無い", () => {
    const events = [logged({ kind: "tool_call", id: "t", name: "Bash", input: LONG }), logged({ kind: "tool_result", id: "other", output: "x", isError: false }, 2)];
    expect(toolDetail(events, "t")).toEqual({ input: LONG });
    expect(toolDetail([...events, logged({ kind: "tool_result", id: "t", output: LONG, isError: false }, 3)], "t")).toEqual({ input: LONG, output: LONG });
    expect(toolDetail(events, "none")).toBeUndefined();
  });
});

describe("サーバーの口", () => {
  const home = mkdtempSync(join(tmpdir(), "cos-brief-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const app = new App({ ...loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome: undefined });
  const handle = createFetch(app, home);
  const { id } = app.conversations.create();
  const log = app.conversations.log(id);
  log.append({ kind: "user", text: "調べて" });
  log.append({ kind: "tool_call", id: "toolu/1", name: "Bash", input: { command: LONG } });
  log.append({ kind: "tool_result", id: "toolu/1", output: LONG, isError: false });
  log.append({ kind: "run_finished", status: "done", durationMs: 1 });
  const ask = (path: string) => handle(new Request(`http://127.0.0.1:${app.config.port}${path}`, { headers: { host: `127.0.0.1:${app.config.port}` } }));

  async function stream(path: string, count: number, during: () => void = () => undefined): Promise<StreamEvent[]> {
    const reader = (await ask(path)).body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const events = () => text.split("\n").flatMap((line) => (line.startsWith("data: {") && line !== "data: {}" ? [line.slice(6)] : []));
    during();
    while (events().length < count) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    return events().map((line) => JSON.parse(line) as StreamEvent);
  }

  test("頼まれない流れ（古い画面）は全文のまま", async () => {
    expect(await stream(`/api/conversations/${id}/events?after=0`, 4)).toEqual(log.read());
  });

  test("brief の流れは、過去の分も、いま起きた分も省く", async () => {
    const events = await stream(eventsPath(id, "2"), 3, () => log.append({ kind: "tool_result", id: "later", output: LONG, isError: false }));
    expect(events.map((event) => [event.seq, "omitted" in event])).toEqual([[3, true], [4, false], [5, true]]);
    expect(log.read().every((event) => !("omitted" in event))).toBe(true);
  });

  test("brief の流れだけに、過去の分の始まりと終わりを知らせる", async () => {
    const kinds = async (path: string) => {
      const reader = (await ask(path)).body!.getReader();
      let text = "";
      for (;;) {
        const part = await Promise.race([reader.read().then(({ value }) => new TextDecoder().decode(value)), Bun.sleep(50).then(() => "")]);
        if (part === "") break;
        text += part;
      }
      await reader.cancel();
      return [...text.matchAll(/^event: (.+)$/gm)].map(([, kind]) => kind!);
    };
    expect(await kinds(eventsPath(id, "0"))).toEqual(["ping", "beat", "replay", "reset", "ready"]);
    expect(await kinds(`/api/conversations/${id}/events?after=0`)).toEqual(["ping", "beat", "reset"]);
  });

  test("全文の口は、入力と出力を返す。無ければ404", async () => {
    expect(await (await ask(toolPath(id, "toolu/1"))).json()).toEqual({ input: { command: LONG }, output: LONG });
    expect((await ask(toolPath(id, "none"))).status).toBe(404);
    expect((await ask(toolPath("c-none", "toolu/1"))).status).toBe(404);
  });
});
