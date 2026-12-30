import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentPolicy, sessionOptions } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { floorOf } from "../src/server/floor.ts";
import { workImage } from "../src/server/workimage.ts";
import { workDir, workRoot } from "../src/server/workplace.ts";
import type { HookOutput } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "cos-own-workdir-"));
const home = join(root, "home");
const main = join(root, "cos");
const outside = join(root, "outside");
const config: Config = { ...loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: main }), camHome: undefined, tracker: undefined, bashGuard: undefined };

const definition = (name: string, fields: string) => `---\nname: ${JSON.stringify(name)}\ndescription: x\n${fields}\n---\n本文\n`;
const AGENTS = {
  reader: "tools: Bash, Read",
  other: "tools: Bash, Read",
  barred: "tools: Bash, Read\ndisallowedTools: Write",
  closed: "tools: Read",
  open: "",
};

beforeAll(() => {
  for (const dir of [join(config.agentsDir, "local"), outside, config.space]) mkdirSync(dir, { recursive: true });
  for (const [name, fields] of Object.entries(AGENTS)) writeFileSync(join(config.agentsDir, `${name}.md`), definition(name, name === "closed" ? fields : `cos-access: read\n${fields}`));
  writeFileSync(join(config.agentsDir, "dots.md"), definition("..", "cos-access: read\ntools: Bash, Read"));
  writeFileSync(join(config.agentsDir, "scout.md"), definition("scout", "tools: Read\ncos-access: research"));
  const fenced = { access: "fenced" };
  writeFileSync(config.settingsFile, JSON.stringify({ bots: { reader: fenced, other: fenced, barred: fenced, open: fenced, "..": fenced, closed: fenced } }));
  writeFileSync(join(outside, "there.txt"), "元の中身");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const own = (bot: string, id: string) => workDir(config.space, bot, id);
const begin = (bot: string, id: string) => floorOf(config).runs.begin({ id, bot }, currentPolicy(config));
const optionsOf = (bot: string, id?: string) => sessionOptions(config, "/bin/false", { bot, id, policy: currentPolicy(config) });

// 組み立てた PreToolUse の hook を全部通して、断った理由を集める。
async function denials(bot: string, id: string | undefined, tool_name: string, tool_input: object, agent_type = bot): Promise<string[]> {
  const reasons: string[] = [];
  const signal = AbortSignal.timeout(5_000);
  for (const { matcher, hooks } of optionsOf(bot, id).hooks!.PreToolUse!) {
    if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test(tool_name)) continue;
    for (const hook of hooks) {
      const output = (await hook({ hook_event_name: "PreToolUse", cwd: config.space, agent_type, tool_name, tool_input } as never, "t", { signal })) as HookOutput;
      if (output.hookSpecificOutput?.permissionDecision === "deny") reasons.push(output.hookSpecificOutput.permissionDecisionReason ?? "");
    }
  }
  return reasons;
}
const writes = async (file_path: string, { bot = "reader", id = "b-1", tool = "Write" } = {}) =>
  (await denials(bot, id, tool, { file_path, content: "x" })).length === 0;

describe("読むだけの bot の作業の置き場", () => {
  beforeAll(() => {
    begin("reader", "b-1");
    begin("reader", "b-2");
    begin("other", "b-1");
  });

  test("置き場はサーバーが作る", () => expect(existsSync(own("reader", "b-1"))).toBe(true));

  test("名前がフォルダ1つ分でない bot の置き場は作らず、書けない", async () => {
    begin("..", "b-9");
    expect(existsSync(join(config.space, "b-9"))).toBe(false);
    expect(await writes(join(config.space, "b-9", "a.txt"), { bot: "..", id: "b-9" })).toBe(false);
  });

  test("自分の置き場には書ける", async () => {
    expect(await writes(join(own("reader", "b-1"), "a.txt"))).toBe(true);
    expect(await writes(join(own("reader", "b-1"), "sub", "b.md"))).toBe(true);
    expect(await writes(join(own("reader", "b-1"), "a.txt"), { tool: "Edit" })).toBe(true);
  });

  const refused: [string, () => string][] = [
    ["置き場の外", () => join(outside, "new.txt")],
    ["作業場所の直下", () => join(config.space, "a.txt")],
    ["work の直下", () => join(workRoot(config.space), "a.txt")],
    ["bot の名前の直下", () => join(workRoot(config.space), "reader", "a.txt")],
    ["置き場そのもの", () => own("reader", "b-1")],
    ["同じ名前の別の呼び出し", () => join(own("reader", "b-2"), "a.txt")],
    ["ID が前方だけ同じ呼び出し", () => join(own("reader", "b-1-x"), "a.txt")],
    ["ほかの bot の同じ ID", () => join(own("other", "b-1"), "a.txt")],
    [".. で隣の呼び出し", () => `${own("reader", "b-1")}/../b-2/a.txt`],
    [".. で外", () => `${own("reader", "b-1")}/../../../a.txt`],
    ["相対パス", () => "work/reader/b-1/a.txt"],
    ["指示のファイル", () => join(own("reader", "b-1"), "claude.MD")],
    ["skill の置き場", () => join(own("reader", "b-1"), ".claude", "skills", "s", "SKILL.md")],
    ["git の置き場の HEAD", () => join(own("reader", "b-1"), "r", "HEAD")],
    [".git の中", () => join(own("reader", "b-1"), "r", ".git", "x.txt")],
    ["bun が cwd から読む設定", () => join(own("reader", "b-1"), "bunfig.toml")],
    ["cwd の環境変数のファイル", () => join(own("reader", "b-1"), ".env")],
    ["agent-browser が cwd から読む設定", () => join(own("reader", "b-1"), "agent-browser.JSON")],
    ["字形の違う指示のファイル", () => join(own("reader", "b-1"), "agent\u017f.md")],
    ["拡張子の無いファイル", () => join(own("reader", "b-1"), "config")],
    ["動かせるファイル", () => join(own("reader", "b-1"), "p.ts")],
  ];
  test.each(refused)("書けない: %s", async (_name, path) => expect(await writes(path())).toBe(false));

  test("置き場の中のシンボリックリンクからは、外へもほかの置き場へも書けない", async () => {
    const dir = own("reader", "b-1");
    symlinkSync(outside, join(dir, "dir-link"));
    symlinkSync(join(outside, "there.txt"), join(dir, "file-link.txt"));
    symlinkSync(join(outside, "not-yet.txt"), join(dir, "dangling.txt"));
    symlinkSync(own("other", "b-1"), join(dir, "neighbor"));
    for (const path of ["dir-link/a.txt", "file-link.txt", "dangling.txt", "neighbor/a.txt"]) expect([path, await writes(join(dir, path))]).toEqual([path, false]);
  });

  test("置き場や bot の名前のフォルダが、シンボリックリンクに替わっていたら書けない", async () => {
    begin("reader", "b-3");
    rmSync(own("reader", "b-3"), { recursive: true });
    symlinkSync(outside, own("reader", "b-3"));
    expect(await writes(join(own("reader", "b-3"), "a.txt"), { id: "b-3" })).toBe(false);
    rmSync(join(workRoot(config.space), "open"), { recursive: true, force: true });
    symlinkSync(join(workRoot(config.space), "other"), join(workRoot(config.space), "open"));
    expect(await writes(join(own("open", "b-1"), "a.txt"), { bot: "open" })).toBe(false);
  });

  test("呼び出しの ID が無いか、セッションと違う bot の名前では書けない", async () => {
    const file_path = join(own("reader", "b-1"), "a.txt");
    expect(await denials("reader", undefined, "Write", { file_path })).not.toEqual([]);
    expect(await denials("reader", "b-1", "Write", { file_path }, "other")).not.toEqual([]);
  });

  test("調べものの bot と、何も許していない bot は書けない", async () => {
    for (const bot of ["scout", "closed"]) {
      begin(bot, "b-1");
      expect([bot, await writes(join(own(bot, "b-1"), "a.txt"), { bot })]).toEqual([bot, false]);
    }
  });

  test.each(["mkdir", "touch"])("Bash の %s は置き場の中でも止まる", async (command) => {
    expect((await denials("reader", "b-1", "Bash", { command: `${command} ${own("reader", "b-1")}/x` })).join()).toContain("読むコマンドの一覧にありません");
  });

  test("Bash のリダイレクトは置き場の中でも止まる", async () => {
    expect((await denials("reader", "b-1", "Bash", { command: `echo x > ${own("reader", "b-1")}/x` })).join()).toContain("読むだけの bot");
  });

  test("置き場の画像は画面に出せる", () => {
    const png = join(own("reader", "b-1"), "shot.png");
    writeFileSync(png, Buffer.from("89504e470d0a1a0a", "hex"));
    expect(workImage(workRoot(config.space), png)?.type).toBe("image/png");
  });
});

describe("定義の tools に Write が無い読むだけの bot", () => {
  const given = (bot: string) => optionsOf(bot, "b-1").agents?.[bot];

  test("サーバーが Write を足した定義を渡す", () => {
    expect(given("reader")?.tools).toEqual(["Bash", "Read", "Write"]);
    expect(given("reader")?.prompt).toBe("本文");
    expect(readFileSync(join(config.agentsDir, "reader.md"), "utf8")).toContain("tools: Bash, Read\n");
  });

  test.each(["barred", "closed", "scout", "open"])("%s の定義は差し替えない", (bot) => expect(given(bot)).toBeUndefined());
});
