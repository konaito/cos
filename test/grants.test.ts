import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolViolation } from "../src/server/access.ts";
import { addBot, type NewBot, recordLocal, seedGrants } from "../src/server/botmaker.ts";
import { currentPolicy, sessionOptions } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { catalogOf } from "../src/server/desk.ts";
import { grantsDir, readGrants } from "../src/server/grants.ts";
import { ENTRANCE_AGENT } from "../src/shared/protocol.ts";
import { NOREPLY, ROOT, type HookOutput } from "./support.ts";

const bot: NewBot = { name: "clock-maker", description: "時計の話をする", tools: ["Read", "Bash", "Write", "Edit"], maxTurns: 5, instructions: "時刻を返す。" };

function place(settings: object = {}) {
  const top = mkdtempSync(join(tmpdir(), "cos-grants-"));
  const agentsRoot = join(top, "defs");
  const agentsDir = join(agentsRoot, ".claude", "agents");
  const home = join(top, "home");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({ github: { owner: "alice", commitEmail: NOREPLY }, ...settings }));
  const config: Config = { ...loadConfig({ home, agentsRoot: ROOT, settingsFile: join(home, "config.json"), port: 1, camHome: undefined, bashGuard: undefined }), agentsRoot, agentsDir, space: join(home, "space") };
  mkdirSync(config.space);
  return config;
}

const local = (config: Config, name = bot.name) => join(config.agentsDir, "local", `${name}.md`);
const write = (config: Config, name: string, fields: string, body = "指示") => {
  mkdirSync(join(config.agentsDir, "local"), { recursive: true });
  writeFileSync(local(config, name), `---\nname: ${name}\ndescription: x\n${fields}\n---\n\n${body}\n`);
};
const settingsOf = (config: Config, settings: object) => writeFileSync(config.settingsFile, JSON.stringify(settings));
const accessOf = (config: Config, name = bot.name) => currentPolicy(config).of(name).access;

// claude を起動せずに、会話に登録する hook をそのまま順に通す。
async function denied(config: Config, name: string, tool_name: string, tool_input: object) {
  const options = sessionOptions(config, "/bin/false", { bot: name, id: "b-1", policy: currentPolicy(config) });
  for (const { matcher, hooks } of options.hooks!.PreToolUse!) {
    if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test(tool_name)) continue;
    for (const hook of hooks) {
      const input = { hook_event_name: "PreToolUse", agent_type: name, tool_name, tool_input, cwd: config.space } as never;
      const output = (await hook(input, "t", { signal: new AbortController().signal })) as HookOutput;
      if (output.hookSpecificOutput?.permissionDecision === "deny") return output.hookSpecificOutput.permissionDecisionReason!;
    }
  }
  return undefined;
}

describe("add_bot で足した bot", () => {
  test("設定を書かずに、定義の道具を使える", async () => {
    const config = place();
    expect(addBot(bot, config).ok).toBe(true);
    expect(accessOf(config)).toBe("write");
    expect(currentPolicy(config).blocked(bot.name)).toBeUndefined();
    for (const command of ["bun --version", "agent-browser open https://example.com", "echo x > /tmp/cos-grants-probe"]) {
      expect(await denied(config, bot.name, "Bash", { command })).toBeUndefined();
    }
    expect(await denied(config, bot.name, "Write", { file_path: "/tmp/cos-grants-probe" })).toBeUndefined();
  });

  test.each([
    [["WebSearch", "WebFetch"], "none"],
    [["Read", "Grep"], "none"],
    [["Read", "WebFetch"], "read"],
    [["Bash"], "write"],
  ] as const)("道具に足りる権限だけになる: %p", (tools, access) => {
    const config = place();
    addBot({ ...bot, tools: [...tools] }, config);
    expect(accessOf(config)).toBe(access);
    expect(currentPolicy(config).blocked(bot.name)).toBeUndefined();
  });

  test("指示だけの手直しと、道具を減らす手直しでは、許可は消えない", () => {
    const config = place();
    addBot(bot, config);
    write(config, bot.name, "tools: Read, Bash, Write, Edit", "別の指示");
    expect(accessOf(config)).toBe("write");
    write(config, bot.name, "tools: Read, WebFetch");
    // Web を足すのは、足したときより広い。
    expect(accessOf(config)).toBe("none");
    write(config, bot.name, "tools: Read, Write");
    expect(accessOf(config)).toBe("write");
  });

  test.each([
    ["道具を足した", "tools: Read, Bash, Write, Edit, WebFetch"],
    ["道具の指定を消した", ""],
    ["hooks を足した", "tools: Read, Bash\nhooks: {}"],
    ["mcpServers を足した", "tools: Read, Bash\nmcpServers: {}"],
  ])("%s定義は、自動では許さない", async (_, fields) => {
    const config = place();
    addBot(bot, config);
    write(config, bot.name, fields);
    expect(accessOf(config)).toBe("none");
    expect(await denied(config, bot.name, "Bash", { command: "bun --version" })).toContain("許されていない");
    expect(currentPolicy(config).blocked(bot.name)).toContain('access に "write"');
  });

  test("読むだけで足した bot に、記憶を足して要る権限が増えたら、許さない", () => {
    const config = place();
    addBot({ ...bot, tools: ["WebFetch"] }, config);
    write(config, bot.name, "tools: WebFetch\nmemory: project");
    expect(accessOf(config)).toBe("none");
  });

  test("設定に書いた access が、控えより先", async () => {
    const config = place();
    addBot(bot, config);
    settingsOf(config, { bots: { [bot.name]: { access: "none" } } });
    expect(accessOf(config)).toBe("none");
    expect(currentPolicy(config).blocked(bot.name)).toContain('"none"');
    settingsOf(config, { bots: { [bot.name]: { access: "read" } } });
    expect(accessOf(config)).toBe("read");
    expect(await denied(config, bot.name, "Bash", { command: "bun --version" })).toContain("読むだけ");
  });

  test("\"read\" に狭めた bot は、立てる前と一覧で、使えない道具と直し方が分かる", () => {
    const config = place({ bots: { [bot.name]: { access: "read" } } });
    addBot(bot, config);
    const policy = currentPolicy(config);
    expect(policy.blocked(bot.name)).toBeUndefined();
    expect(policy.narrowed(bot.name)).toBe("定義の道具のうち Write、Edit は使えない。Bash は読むコマンドと scripts の範囲だけ");
    expect(catalogOf(ENTRANCE_AGENT, policy)).toContain('意図して狭めたのでなければ、持ち主が "write" と書く');
  });

  test("Bash を読むコマンドだけに使う \"read\" の bot は、立てられるまま", () => {
    const config = place({ bots: { "log-reader": { access: "read" } } });
    write(config, "log-reader", "tools: Read, Bash");
    const policy = currentPolicy(config);
    expect(policy.blocked("log-reader")).toBeUndefined();
    expect(policy.narrowed("log-reader")).toBe("Bash は読むコマンドと scripts の範囲だけ");
  });

  test("先に設定で狭めてあれば、返事もそう言う", () => {
    const config = place({ bots: { [bot.name]: { access: "none" } } });
    expect(addBot(bot, config).text).toContain('"none" になる');
  });

  test("残る制限: public の作成、マージ、設定と定義の置き場への書き込み、控えの読み書き", async () => {
    const config = place();
    addBot(bot, config);
    const dir = grantsDir(config.home);
    for (const command of [
      "gh repo create alice/x --public",
      "gh repo edit alice/x --visibility public --accept-visibility-change-consequences",
      "gh pr merge 1 -R alice/x --squash",
      `echo '{}' > ${config.settingsFile}`,
      `echo x > ${local(config)}`,
      `cat ${dir}/key`,
      `cat ${dir}/bots.json`,
      "cat ../grants/key",
      "cat ../grants/$F",
    ]) {
      expect([command, await denied(config, bot.name, "Bash", { command })]).not.toEqual([command, undefined]);
    }
    for (const [tool, input] of [
      ["Read", { file_path: join(dir, "key") }],
      ["Write", { file_path: join(dir, "bots.json") }],
      ["Edit", { file_path: "../grants/bots.json" }],
      ["Grep", { pattern: ".", path: dir }],
      ["Glob", { pattern: "*", path: dir }],
      ["Write", { file_path: local(config) }],
      ["Write", { file_path: config.settingsFile }],
    ] as const) {
      expect([tool, input, await denied(config, bot.name, tool, input)]).not.toEqual([tool, input, undefined]);
    }
    expect(await denied(config, bot.name, "mcp__cos__add_bot", {})).toBeString();
    expect(await denied(config, bot.name, "mcp__cos__start_bot", {})).toBeString();
  });

  test("控えを書き換えたら、どれも使わない", () => {
    const config = place();
    addBot(bot, config);
    const file = join(grantsDir(config.home), "bots.json");
    writeFileSync(file, readFileSync(file, "utf8").replace("clock-maker", "other-maker"));
    expect(readGrants(config.home).size).toBe(0);
    seedGrants(config);
    expect(readGrants(config.home).size).toBe(0);
  });
});

describe("控えの置き場を検索で指す", () => {
  function handMade() {
    const config = place();
    write(config, "hand-made", "tools: Read, Grep, Glob");
    mkdirSync(join(config.home, "grants"));
    mkdirSync(join(config.home, "approvals"));
    return config;
  }

  test("COS_HOME を起点にした Grep と、置き場の中を指す Grep と Glob は止まる", async () => {
    const config = handMade();
    for (const [tool, input] of [
      ["Grep", { pattern: ".", path: config.home }],
      ["Grep", { pattern: ".", path: `${config.home}/` }],
      ["Grep", { pattern: ".", path: ".." }],
      ["Grep", { pattern: ".", path: join(config.home, "grants") }],
      ["Grep", { pattern: ".", path: "../approvals" }],
      ["Glob", { pattern: "*", path: join(config.home, "grants") }],
      ["Glob", { pattern: "../grants/*" }],
      ["Glob", { pattern: `${config.home}/approvals/*` }],
    ] as const) {
      expect([tool, input, await denied(config, "hand-made", tool, input)]).not.toEqual([tool, input, undefined]);
    }
  });

  test("ホーム、/、上のフォルダからの検索と、名前を並べるだけの Glob は通る", async () => {
    const config = handMade();
    for (const [tool, input] of [
      ["Grep", { pattern: "x" }],
      ["Grep", { pattern: "x", path: "/" }],
      ["Grep", { pattern: "x", path: "~" }],
      ["Grep", { pattern: "x", path: join(config.home, "..") }],
      ["Grep", { pattern: "x", path: join(config.home, "projects") }],
      ["Glob", { pattern: "**/*.md" }],
      ["Glob", { pattern: "**/*.md", path: "/" }],
      ["Glob", { pattern: "**/*.md", path: "~" }],
      ["Glob", { pattern: "**/key", path: config.home }],
      ["Glob", { pattern: "../**/key" }],
      ["Glob", { pattern: `${config.home}/**/key` }],
      ["Glob", { pattern: "*/../*.md" }],
    ] as const) {
      expect([tool, input, await denied(config, "hand-made", tool, input)]).toEqual([tool, input, undefined]);
    }
  });

  // 大文字と小文字を区別しないのは macOS。
  test.skipIf(process.platform !== "darwin")("大文字で指しても止まる", async () => {
    const config = place();
    addBot(bot, config);
    mkdirSync(join(config.home, "approvals"));
    for (const [tool, input] of [
      ["Read", { file_path: "../GRANTS/key" }],
      ["Read", { file_path: "../APPROVALS/key" }],
      ["Grep", { pattern: ".", path: "../Grants" }],
      ["Grep", { pattern: ".", path: config.home.toUpperCase() }],
      ["Glob", { pattern: "../GRANTS/*" }],
      ["Bash", { command: "cat ../GRANTS/key" }],
      ["Bash", { command: "cat ../Approvals/$F" }],
    ] as const) {
      expect([tool, input, await denied(config, bot.name, tool, input)]).not.toEqual([tool, input, undefined]);
    }
  });
});

describe("手で置いた定義", () => {
  test("自動では許さず、理由と直し方を返し、一覧にも出る", () => {
    const config = place();
    write(config, "hand-made", "tools: Read, Bash");
    seedGrants(config);
    const policy = currentPolicy(config);
    expect(policy.of("hand-made").access).toBe("none");
    expect(policy.blocked("hand-made")).toContain("控えが無い");
    expect(policy.blocked("hand-made")).toContain('bots.hand-made.access に "write"');
    expect(catalogOf(ENTRANCE_AGENT, policy)).toContain("いまは立てられない");
    expect(toolViolation("Bash", {}, "/", "hand-made", false, policy)).toBeString();
  });
});

// この変更より前の add_bot と同じく、控えを作らずに local/ の git にだけ残す。
function addedBeforeGrants(config: Config, name: string, fields = "tools: Read, Bash") {
  recordLocal(config.agentsDir, "手で変えた分");
  write(config, name, fields);
  expect(recordLocal(config.agentsDir, `${name} を足す`)).toBe("recorded");
}

describe("控えができる前に足した bot の写し", () => {
  test("add_bot で足した分だけを、一度だけ写す", () => {
    const config = place();
    addedBeforeGrants(config, "old-maker");
    write(config, "hand-made", "tools: Read, Bash");
    recordLocal(config.agentsDir, "手で変えた分");
    seedGrants(config);
    expect(accessOf(config, "old-maker")).toBe("write");
    expect(accessOf(config, "hand-made")).toBe("none");

    // 2回目以降は、同じ形の履歴を足しても写さない。
    addedBeforeGrants(config, "late-maker");
    seedGrants(config);
    expect(accessOf(config, "late-maker")).toBe("none");
    expect(accessOf(config, "old-maker")).toBe("write");
  });

  test("足した後に道具を増やした定義は、足したときの道具までしか写らない", () => {
    const config = place();
    addedBeforeGrants(config, "old-maker", "tools: Read");
    write(config, "old-maker", "tools: Read, Bash");
    recordLocal(config.agentsDir, "手で変えた分");
    seedGrants(config);
    expect(accessOf(config, "old-maker")).toBe("none");
  });

  test("消してから手で置き直した定義は、写さない", () => {
    const config = place();
    addedBeforeGrants(config, "old-maker");
    rmSync(local(config, "old-maker"));
    recordLocal(config.agentsDir, "手で変えた分");
    write(config, "old-maker", "tools: Read, Bash");
    recordLocal(config.agentsDir, "手で変えた分");
    seedGrants(config);
    expect(accessOf(config, "old-maker")).toBe("none");
  });

  test("題だけ似せても、ほかのファイルを一緒に置いたコミットは数えない", () => {
    const config = place();
    write(config, "one-maker", "tools: Bash");
    write(config, "two-maker", "tools: Bash");
    recordLocal(config.agentsDir, "one-maker を足す");
    seedGrants(config);
    expect(readGrants(config.home).size).toBe(0);
  });

  test("先に add_bot をしても、前の分は写る", () => {
    const config = place();
    addedBeforeGrants(config, "old-maker");
    addBot(bot, config);
    expect([accessOf(config, "old-maker"), accessOf(config)]).toEqual(["write", "write"]);
  });
});
