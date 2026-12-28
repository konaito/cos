import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryDirOf, parseAgentFile, readAgents, readMemory } from "../src/server/agents.ts";
import { loadConfig } from "../src/server/config.ts";
import { scrubEnv, sessionEnv } from "../src/server/env.ts";
import { hostAllowed, originAllowed } from "../src/server/http.ts";
import { parseCamUsage } from "../src/server/profile.ts";
import { prepareSpace } from "../src/server/space.ts";

describe("定義ファイルの読み取り", () => {
  test("frontmatter の項目を読む", () => {
    const agent = parseAgentFile(
      "---\nname: researcher\ndescription: 調べる\ntools: WebSearch, WebFetch\nskills:\n  - now-search\nmemory: project\nmaxTurns: 40\n---\n\n本文",
      "researcher.md",
    );
    expect(agent).toMatchObject({
      name: "researcher",
      description: "調べる",
      tools: ["WebSearch", "WebFetch"],
      skills: ["now-search"],
      memory: "project",
      maxTurns: 40,
      loadable: true,
      entrance: false,
    });
  });

  test("cos は入口として印を付ける", () => {
    expect(parseAgentFile("---\nname: cos\ndescription: 入口\ntools: Agent\n---\n", "cos.md").entrance).toBe(true);
  });

  const skipped: [string, string, string][] = [
    ["description が無い", "---\nname: no-description\n---\n本文", "description が無い"],
    ["name が無い", "---\ndescription: 説明だけ\n---\n本文", "name が無い"],
    ["frontmatter が無い", "# ただの文書", "frontmatter が無い"],
    ["name に : がある", "---\nname: a:b\ndescription: x\n---\n", ": を含む"],
    ["YAML が壊れている", "---\nname: [broken\ndescription: x\n---\n", "YAML が読めない"],
  ];
  for (const [title, raw, reason] of skipped) {
    test(`読み込まれない: ${title}`, () => {
      const agent = parseAgentFile(raw, "x.md");
      expect(agent.loadable).toBe(false);
      expect(agent.skipReason).toContain(reason);
    });
  }

  test("サブフォルダも読む", () => {
    const dir = mkdtempSync(join(tmpdir(), "cos-agents-"));
    mkdirSync(join(dir, "research"));
    writeFileSync(join(dir, "cos.md"), "---\nname: cos\ndescription: 入口\n---\n");
    writeFileSync(join(dir, "research", "deep.md"), "---\nname: deep\ndescription: 深く調べる\n---\n");
    expect(readAgents(dir).map((agent) => [agent.name, agent.file])).toEqual([
      ["cos", "cos.md"],
      ["deep", "research/deep.md"],
    ]);
  });

  test("定義のディレクトリが無ければ空", () => {
    expect(readAgents(join(tmpdir(), "cos-agents-missing"))).toEqual([]);
  });
});

describe("記憶の置き場", () => {
  test("project と local は作業場所の下、user と指定なしは持たない", () => {
    expect(memoryDirOf("/s", { name: "a", memory: "project" })).toBe("/s/.claude/agent-memory/a");
    expect(memoryDirOf("/s", { name: "a", memory: "local" })).toBe("/s/.claude/agent-memory-local/a");
    expect(memoryDirOf("/s", { name: "a", memory: "user" })).toBeUndefined();
    expect(memoryDirOf("/s", { name: "a", memory: undefined })).toBeUndefined();
  });

  test("MEMORY.md を先頭に並べる", () => {
    const dir = mkdtempSync(join(tmpdir(), "cos-memory-"));
    writeFileSync(join(dir, "a-note.md"), "a");
    writeFileSync(join(dir, "MEMORY.md"), "索引");
    writeFileSync(join(dir, "skip.txt"), "x");
    expect(readMemory(dir).map((file) => file.file)).toEqual(["MEMORY.md", "a-note.md"]);
    expect(readMemory(undefined)).toEqual([]);
  });
});

describe("作業場所の用意", () => {
  test("bot が名指ししたスキルだけをつなぎ、名指しが消えたら外す", () => {
    const root = mkdtempSync(join(tmpdir(), "cos-space-"));
    const source = join(root, "skills");
    mkdirSync(join(source, "now-search"), { recursive: true });
    mkdirSync(join(source, "other"), { recursive: true });
    writeFileSync(join(source, "now-search", "SKILL.md"), "---\nname: now-search\n---\n");
    writeFileSync(join(source, "other", "SKILL.md"), "---\nname: other\n---\n");
    const config = loadConfig({ home: join(root, "home"), space: join(root, "home", "space"), agentsRoot: join(root, "defs") });
    const bot = (skills: string) => parseAgentFile(`---\nname: r\ndescription: d\nskills: ${skills}\n---\n`, "r.md");

    expect(prepareSpace(config, [bot("now-search, absent")], [source])).toEqual({ linked: ["now-search"], missing: ["absent"] });
    const link = join(config.space, ".claude", "skills", "now-search");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(join(link, "SKILL.md"))).toBe(true);
    expect(existsSync(join(config.space, ".claude", "skills", "other"))).toBe(false);
    expect(existsSync(join(config.space, "work"))).toBe(true);

    prepareSpace(config, [bot("other")], [source]);
    expect(existsSync(link)).toBe(false);
    expect(existsSync(join(config.space, ".claude", "skills", "other"))).toBe(true);
  });

  test("パスを含む名前はつながない", () => {
    const root = mkdtempSync(join(tmpdir(), "cos-space-"));
    const config = loadConfig({ home: root, space: join(root, "space"), agentsRoot: join(root, "defs") });
    const bot = parseAgentFile("---\nname: r\ndescription: d\nskills:\n  - ../../etc\n---\n", "r.md");
    expect(prepareSpace(config, [bot], [root])).toEqual({ linked: [], missing: ["../../etc"] });
  });
});

describe("claude に渡す環境変数", () => {
  test("API 鍵と親セッションの変数を落とす", () => {
    const env = scrubEnv({
      PATH: "/bin",
      ANTHROPIC_API_KEY: "sk-x",
      CLAUDE_CODE_OAUTH_TOKEN: "t",
      CLAUDECODE: "1",
      CLAUDE_CONFIG_DIR: "/x",
      MY_CLAUDE_NOTE: "残す",
      EMPTY: undefined,
    });
    expect(env).toEqual({ PATH: "/bin", MY_CLAUDE_NOTE: "残す" });
  });

  test("CoS のセッションの決まりを足す", () => {
    const env = sessionEnv({ PATH: "/bin", CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "3" }, "haiku");
    expect(env).toMatchObject({
      CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "2",
      CLAUDE_CODE_SUBAGENT_MODEL: "haiku",
    });
    expect(sessionEnv({}).CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
  });
});

describe("アカウントの選び方", () => {
  test("使えるアカウントがあれば best を返す", () => {
    expect(parseCamUsage('{"best":"cto","choice":"normal","next_available":null,"accounts":[]}')).toEqual({
      best: "cto",
      choice: "normal",
      nextAvailable: undefined,
    });
  });
  test("どれも使えなければ best を返さず、戻る時刻を返す", () => {
    expect(parseCamUsage('{"best":"coo","choice":"none","next_available":1798318200,"accounts":[]}')).toEqual({
      best: undefined,
      choice: "none",
      nextAvailable: 1798318200,
    });
  });
  test("形が違えば投げる", () => {
    expect(() => parseCamUsage('{"accounts":[]}')).toThrow();
  });
});

describe("待ち受けの検査", () => {
  test("Host は 127.0.0.1 と localhost の自分のポートだけ", () => {
    expect(hostAllowed("127.0.0.1:4517", 4517)).toBe(true);
    expect(hostAllowed("localhost:4517", 4517)).toBe(true);
    expect(hostAllowed("evil.example:4517", 4517)).toBe(false);
    expect(hostAllowed("127.0.0.1:9999", 4517)).toBe(false);
    expect(hostAllowed(null, 4517)).toBe(false);
  });

  test("公開の Host は、設定した名前と完全に一致するときだけ受け付ける", () => {
    const hosts = ["cos-api.example"];
    expect(hostAllowed("cos-api.example", 4517, hosts)).toBe(true);
    expect(hostAllowed("127.0.0.1:4517", 4517, hosts)).toBe(true);
    expect(hostAllowed("cos-api.example", 4517)).toBe(false);
    expect(hostAllowed("cos-api.example:4517", 4517, hosts)).toBe(false);
    expect(hostAllowed("x.cos-api.example", 4517, hosts)).toBe(false);
    expect(hostAllowed("cos-api.example.evil", 4517, hosts)).toBe(false);
    expect(hostAllowed(null, 4517, hosts)).toBe(false);
  });
  test("書き込みは許した Origin からだけ", () => {
    const allowed = ["http://127.0.0.1:4517"];
    expect(originAllowed("http://127.0.0.1:4517", "POST", allowed)).toBe(true);
    expect(originAllowed("https://evil.example", "POST", allowed)).toBe(false);
    expect(originAllowed(null, "POST", allowed)).toBe(false);
    expect(originAllowed(null, "GET", allowed)).toBe(true);
    expect(originAllowed("https://evil.example", "GET", allowed)).toBe(false);
  });
});
