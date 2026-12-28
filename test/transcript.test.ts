import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sdk from "../node_modules/@anthropic-ai/claude-agent-sdk/package.json";
import app from "../package.json";
import { findSession, isSessionId, readSession, resumeCommand } from "../src/server/transcript.ts";
import { Book, jsonl, SESSION, shelf, type Shelf } from "./transcript-fixture.ts";

let place: Shelf;
const before = process.env.CLAUDE_CONFIG_DIR;
beforeEach(() => {
  place = shelf();
  process.env.CLAUDE_CONFIG_DIR = place.config;
});
afterEach(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = before;
  rmSync(place.config, { recursive: true, force: true });
});

const talk = () => new Book().user("こんにちは").say("どうも");

describe("記録を読む", () => {
  test("SDK の版を固定している", () => {
    expect(app.dependencies["@anthropic-ai/claude-agent-sdk"]).toBe(sdk.version);
  });

  test("全部の行と、subagent と呼び出しの対応が返り、元のファイルは変わらない", async () => {
    const { entries } = talk().add({ type: "system", subtype: "compact_boundary", parentUuid: null }).user("要約", { isCompactSummary: true }).say("続き");
    place.write(entries);
    const nested = join(place.folder, SESSION, "subagents");
    mkdirSync(nested, { recursive: true });
    const inner = new Book().user("数えて").say("7文字").entries.map((entry) => ({ ...entry, isSidechain: true, agentId: "a1" }));
    writeFileSync(join(nested, "agent-a1.jsonl"), jsonl(inner));
    writeFileSync(join(nested, "agent-a1.meta.json"), JSON.stringify({ agentType: "counter", toolUseId: "toolu_1" }));
    const raw = readFileSync(place.file, "utf8");

    const loaded = await readSession(SESSION, place.space);
    if (loaded.state !== "present") throw new Error(JSON.stringify(loaded));
    expect(loaded.transcript.entries).toEqual(entries);
    expect(loaded.transcript.subagents).toEqual([{ agentId: "a1", toolUseId: "toolu_1", entries: inner }]);
    expect(loaded.whole).toBe(true);
    expect(readFileSync(place.file, "utf8")).toBe(raw);
  });

  test("書いている途中の行は飛ばし、まだ続くと分かる", async () => {
    place.write(talk().entries);
    appendFileSync(place.file, '{"type":"assistant","mess');
    const loaded = await readSession(SESSION, place.space);
    expect(loaded).toMatchObject({ state: "present", whole: false });
    if (loaded.state === "present") expect(loaded.transcript.entries).toHaveLength(2);
  });

  test("ファイルも置き場も無ければ「無い」", async () => {
    expect(await readSession(SESSION, place.space)).toEqual({ state: "missing" });
    rmSync(join(place.config, "projects"), { recursive: true });
    expect(await readSession(SESSION, place.space)).toEqual({ state: "missing" });
  });

  test.each([
    ["ファイルに権限が無い", () => chmodSync(place.file, 0)],
    ["置き場に権限が無い", () => chmodSync(place.folder, 0)],
    ["ファイルが空", () => writeFileSync(place.file, "")],
  ])("%s ときは「読めない」で、「無い」にしない", async (_name, spoil) => {
    place.write(talk().entries);
    spoil();
    const loaded = await readSession(SESSION, place.space);
    chmodSync(place.folder, 0o700);
    expect(loaded.state).toBe("unreadable");
  });

  test("別の作業場所の記録は渡さない", async () => {
    place.write(talk().entries);
    expect(await readSession(SESSION, "/work/cos-test/other")).toEqual({ state: "missing" });
  });

  test.each(["", "../../etc/passwd", `../${SESSION}`, `${SESSION}/x`, SESSION.replaceAll("-", ""), `${SESSION}\n`, undefined])("sessionId でない %p は探さない", (value) => {
    expect(isSessionId(value)).toBe(false);
    expect(findSession(value as string).state).toBe("unreadable");
    expect(() => resumeCommand(place.space, value as string)).toThrow();
  });

  test("続けるコマンドは、空白と引用符のある場所でも1つのパスになる", () => {
    const command = resumeCommand("/work/it's here", SESSION);
    expect(command.endsWith(` && claude --resume ${SESSION}`)).toBe(true);
    const shell = Bun.spawnSync(["/bin/sh", "-c", `printf %s ${command.slice(3).split(" && ")[0]}`]);
    expect(shell.stdout.toString()).toBe("/work/it's here");
  });
});
