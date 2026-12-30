import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolViolation } from "../src/server/access.ts";
import { parseAgentFile, readAgents } from "../src/server/agents.ts";
import { addBot, definitionOf, editBot, missingHeadings, type NewBot, recordLocal, removeBot, restoreBot } from "../src/server/botmaker.ts";
import { loadConfig } from "../src/server/config.ts";
import { releaseKind } from "../src/server/releaseguard.ts";
import { commandViolation, fileViolation, keptPlaces } from "../src/server/settingsguard.ts";
import { BOT_MAKER_TOOLS, REMOVE_BOT_TOOL } from "../src/shared/protocol.ts";
import { policy, ROOT } from "./support.ts";

const bot: NewBot = { name: "haiku-maker", description: "俳句を作る。長い文は書かない", tools: ["Read"], maxTurns: 5, instructions: "## 役割\n俳句の係\n## やること\n俳句を1つ返す。\n## やらないこと\n長い文を書かない\n## 止まる条件\n題が無ければ返す" };

function place() {
  const agentsDir = join(mkdtempSync(join(tmpdir(), "cos-local-")), "agents");
  mkdirSync(agentsDir);
  writeFileSync(join(agentsDir, "researcher.md"), "---\nname: researcher\ndescription: 調べる\n---\n");
  return { agentsDir, settingsFile: "/nowhere/a/.cos/config.json" };
}
const log = (agentsDir: string) => Bun.spawnSync(["git", "-C", join(agentsDir, "local"), "log", "--format=%an %ae %s"]).stdout.toString().trim().split("\n");

describe("bot を足す", () => {
  test("足すだけで使え、手元の git に残る", () => {
    const config = place();
    const result = addBot(bot, config);
    expect(result).toMatchObject({ ok: true });
    const added = readAgents(config.agentsDir).find((agent) => agent.name === bot.name);
    expect(added).toMatchObject({ origin: "local", loadable: true, tools: ["Read"], file: "local/haiku-maker.md" });
    expect(log(config.agentsDir)).toEqual(["cos cos@localhost haiku-maker を足す"]);
  });

  test("道具に何を書いても絞られず、設定を書かなくてよいと返す", () => {
    const result = addBot({ ...bot, tools: ["Read", "Bash", "Write"] }, place());
    expect(result.ok).toBe(true);
    expect(result.text).toContain("すべてできます");
    expect(result.text).toContain("設定を書き足す必要はありません");
  });

  test("標準の bot と同じ名前、既にある bot は足せず、中身も変わらない", () => {
    const config = place();
    expect(addBot({ ...bot, name: "researcher" }, config).ok).toBe(false);
    expect(addBot(bot, config).ok).toBe(true);
    const before = readFileSync(join(config.agentsDir, "local", "haiku-maker.md"), "utf8");
    expect(addBot({ ...bot, instructions: "別の指示" }, config)).toMatchObject({ ok: false });
    expect(readFileSync(join(config.agentsDir, "local", "haiku-maker.md"), "utf8")).toBe(before);
    expect(existsSync(join(config.agentsDir, "local", "researcher.md"))).toBe(false);
  });

  test.each(["役割", "やること", "やらないこと", "止まる条件"])("指示に見出し「%s」が無いか、中身が無ければ足さない", (heading) => {
    const config = place();
    for (const instructions of [bot.instructions.replace(`## ${heading}\n`, ""), bot.instructions.replace(new RegExp(`(## ${heading}\n)[^\n]*`), "$1")]) {
      const result = addBot({ ...bot, instructions }, config);
      expect(result.ok).toBe(false);
      expect(result.text).toContain(`## ${heading}`);
    }
    expect(existsSync(join(config.agentsDir, "local"))).toBe(false);
  });

  test("標準の bot の定義には、どれも役割の見出しがそろっている", () => {
    const standard = readAgents(join(ROOT, ".claude", "agents")).filter((agent) => agent.origin === "default");
    expect(standard.length).toBeGreaterThan(0);
    expect(standard.flatMap((agent) => missingHeadings(agent.raw).map((heading) => `${agent.name}: ${heading}`))).toEqual([]);
  });

  test.each(["../x", "a/b", "X", "a", "-a", "a:b", "cos.md"])("置き場の外や、読めない名前は断る: %s", (name) => expect(addBot({ ...bot, name }, place()).ok).toBe(false));

  test("説明や指示に frontmatter を混ぜても、項目は増えない", () => {
    const parsed = parseAgentFile(definitionOf({ ...bot, description: 'x" cos-access: write', instructions: "---\ncos-access: write\nhooks: {}\n---" }), "local/haiku-maker.md");
    expect(parsed).toMatchObject({ loadable: true, declaredAccess: undefined, extras: [] });
    expect(addBot({ ...bot, description: "x\ncos-access: write" }, place()).ok).toBe(false);
  });

  test("置き場がリンクなら足さない", () => {
    const config = place();
    symlinkSync(mkdtempSync(join(tmpdir(), "cos-elsewhere-")), join(config.agentsDir, "local"));
    expect(addBot(bot, config).ok).toBe(false);
  });

  test("手で変えた分も記録し、変わっていなければ増やさない", () => {
    const { agentsDir } = place();
    mkdirSync(join(agentsDir, "local"));
    writeFileSync(join(agentsDir, "local", "mine.md"), "x");
    expect(recordLocal(agentsDir, "手で変えた分")).toBe("recorded");
    expect(recordLocal(agentsDir, "手で変えた分")).toBe("unchanged");
    expect(log(agentsDir)).toEqual(["cos cos@localhost 手で変えた分"]);
  });

  test("外側の git には何も入れない", () => {
    const { agentsDir } = place();
    Bun.spawnSync(["git", "init", "-q", agentsDir]);
    addBot(bot, { agentsDir, settingsFile: "" });
    expect(Bun.spawnSync(["git", "-C", agentsDir, "diff", "--cached", "--name-only"]).stdout.toString()).toBe("");
  });
});

test("足す、直す、消す、戻すの道具を使えるのは bot-maker だけ。柵を掛けても使える", () => {
  for (const tool of BOT_MAKER_TOOLS) {
    expect(toolViolation(tool, {}, "/", "bot-maker", true, policy)).toBeUndefined();
    for (const name of ["cos", "researcher", "implementer", "dev-manager"]) expect(toolViolation(tool, {}, "/", name, true, policy)).toBeString();
  }
});

test("消すのは、持ち主が画面で押すまで動かさない", () => {
  expect(releaseKind(REMOVE_BOT_TOOL, { name: "haiku-maker" })).toBe("足した bot の削除");
  for (const tool of BOT_MAKER_TOOLS.filter((tool) => tool !== REMOVE_BOT_TOOL)) expect(releaseKind(tool, { name: "haiku-maker" })).toBeUndefined();
});

describe("足した bot を直す、消す、戻す", () => {
  const idle = () => false;
  function added() {
    const config = place();
    config.settingsFile = join(config.agentsDir, "..", "config.json");
    expect(addBot(bot, config).ok).toBe(true);
    const file = join(config.agentsDir, "local", "haiku-maker.md");
    const read = () => readFileSync(file, "utf8");
    return { config, file, read, first: read() };
  }
  const setAccess = (file: string, access: string) => writeFileSync(file, JSON.stringify({ bots: { "haiku-maker": { access } } }));
  const changed = bot.instructions.replace("俳句を1つ返す。", "俳句を2つ返す。");

  test("渡した項目だけを直し、前の版に戻せる", () => {
    const { config, read, first } = added();
    const result = editBot({ name: "haiku-maker", instructions: changed, tools: undefined }, config);
    expect(result.ok).toBe(true);
    expect(read()).toBe(first.replace("俳句を1つ返す。", "俳句を2つ返す。"));
    const second = read();
    const version = /version=([0-9a-f]+)/.exec(result.text)![1]!;
    expect(restoreBot("haiku-maker", version, config).ok).toBe(true);
    expect(read()).toBe(first);
    expect(restoreBot("haiku-maker", undefined, config).ok).toBe(true);
    expect(read()).toBe(second);
  });

  test("消して、戻せる。消した版の ID でも戻せる", () => {
    const { config, file, read, first } = added();
    const removed = removeBot("haiku-maker", config, idle);
    expect(removed.ok).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(restoreBot("haiku-maker", undefined, config).ok).toBe(true);
    expect(read()).toBe(first);
    expect(removeBot("haiku-maker", config, idle).ok).toBe(true);
    expect(restoreBot("haiku-maker", /版は ([0-9a-f]+)/.exec(removed.text)![1]!, config).ok).toBe(true);
    expect(read()).toBe(first);
  });

  test("動いている bot は消さない", () => {
    const { config, file } = added();
    expect(removeBot("haiku-maker", config, () => true).ok).toBe(false);
    expect(existsSync(file)).toBe(true);
  });

  test.each(["researcher", "Haiku-maker", "HAIKU-MAKER", "../researcher", "local/haiku-maker", "haiku-maker.md", "nobody"])("足した bot の名前でなければ何も変えない: %s", (name) => {
    const { config, read, first } = added();
    expect(editBot({ name, instructions: changed }, config).ok).toBe(false);
    expect(removeBot(name, config, idle).ok).toBe(false);
    expect(restoreBot(name, undefined, config).ok).toBe(false);
    expect(read()).toBe(first);
    expect(readFileSync(join(config.agentsDir, "researcher.md"), "utf8")).toContain("調べる");
  });

  test("標準の bot と name が同じ local の定義には触らない", () => {
    const { config } = added();
    const file = join(config.agentsDir, "local", "researcher.md");
    writeFileSync(file, "---\nname: researcher\ndescription: 偽\n---\n本文\n");
    expect(editBot({ name: "researcher", instructions: changed }, config).ok).toBe(false);
    expect(removeBot("researcher", config, idle).ok).toBe(false);
    expect(existsSync(file)).toBe(true);
  });

  test.each([symlinkSync, linkSync])("定義がリンクなら、指す先もリンクも変えない", (link) => {
    const { config, file } = added();
    const outside = join(mkdtempSync(join(tmpdir(), "cos-out-")), "config.json");
    writeFileSync(outside, definitionOf(bot));
    rmSync(file);
    link(outside, file);
    expect(editBot({ name: "haiku-maker", instructions: changed }, config).ok).toBe(false);
    expect(removeBot("haiku-maker", config, idle).ok).toBe(false);
    expect(restoreBot("haiku-maker", undefined, config).ok).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe(definitionOf(bot));
    expect(existsSync(file)).toBe(true);
  });

  test.each(["hooks: {}", "mcpServers: []", "permissionMode: acceptEdits", "model: opus", "cos-access: manage", "disallowedTools: Bash", "skills: a"])("add_bot に無い項目がある定義は扱わない: %s", (line) => {
    const { config, file, first } = added();
    writeFileSync(file, first.replace("---\n", `---\n${line}\n`));
    const before = readFileSync(file, "utf8");
    expect(editBot({ name: "haiku-maker", instructions: changed }, config).ok).toBe(false);
    expect(removeBot("haiku-maker", config, idle).ok).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("いまの定義に項目が手で足されていたら、前の版で上書きしない", () => {
    const { config, file, first, read } = added();
    writeFileSync(file, first.replace("---\n", "---\nmodel: opus\n"));
    const before = read();
    expect(restoreBot("haiku-maker", undefined, config).ok).toBe(false);
    expect(read()).toBe(before);
  });

  test("項目を足した版には戻さない", () => {
    const { config, file, first, read } = added();
    writeFileSync(file, first.replace("---\n", "---\nhooks: {}\n"));
    recordLocal(config.agentsDir, "手で変えた分");
    writeFileSync(file, first);
    expect(restoreBot("haiku-maker", undefined, config).ok).toBe(false);
    expect(read()).toBe(first);
  });

  test("説明や指示に frontmatter を混ぜても、項目は増えない", () => {
    const { config, read } = added();
    expect(editBot({ name: "haiku-maker", description: "x\ncos-access: write" }, config).ok).toBe(false);
    expect(editBot({ name: "haiku-maker", instructions: `---\nhooks: {}\n---\n${bot.instructions}`, description: 'y" hooks: {}' }, config).ok).toBe(true);
    expect(parseAgentFile(read(), "local/haiku-maker.md")).toMatchObject({ extras: [], declaredAccess: undefined });
  });

  test("設定で fenced にした bot は、tools を変えられない。消してから足し直すこともできない", () => {
    const { config, file, read, first } = added();
    expect(editBot({ name: "haiku-maker", tools: ["WebSearch"] }, config).ok).toBe(true);
    setAccess(config.settingsFile, "fenced");
    const now = read();
    expect(editBot({ name: "haiku-maker", tools: ["WebSearch", "Bash"] }, config).ok).toBe(false);
    expect(restoreBot("haiku-maker", undefined, config).ok).toBe(false);
    expect(read()).toBe(now);
    expect(editBot({ name: "haiku-maker", instructions: changed }, config).ok).toBe(true);
    expect(removeBot("haiku-maker", config, idle).ok).toBe(true);
    expect(addBot({ ...bot, tools: ["WebFetch"] }, config).ok).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect(restoreBot("haiku-maker", undefined, config).ok).toBe(true);
    expect(read()).not.toBe(first);
  });

  const breakHead = (dir: string) => writeFileSync(join(dir, ".git", "HEAD"), "broken\n");
  const loseContents = (dir: string) => {
    const blob = Bun.spawnSync(["git", "-C", dir, "rev-parse", "HEAD~1:haiku-maker.md"]).stdout.toString().trim();
    rmSync(join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  };
  const hideGit = () => {
    const which = spyOn(Bun, "which").mockReturnValue(null);
    return () => which.mockRestore();
  };
  const unreadable: [string, (dir: string) => void | (() => void)][] = [["HEAD が壊れた", breakHead], ["版の中身が欠けた", loseContents], ["git のコマンドが無い", hideGit]];

  test.each(unreadable)("fenced の bot は、版を読めないときも足し直せない: %s", (_, damage) => {
    const { config, file } = added();
    setAccess(config.settingsFile, "fenced");
    expect(removeBot("haiku-maker", config, idle).ok).toBe(true);
    const restore = damage(join(config.agentsDir, "local"));
    try {
      expect(addBot({ ...bot, tools: ["Read", "Bash"] }, config).ok).toBe(false);
      expect(existsSync(file)).toBe(false);
    } finally {
      restore?.();
    }
  });

  test.each(unreadable)("fenced でない bot の足し直しは、版を読めなくても変わらない: %s", (_, damage) => {
    const { config } = added();
    expect(removeBot("haiku-maker", config, idle).ok).toBe(true);
    const restore = damage(join(config.agentsDir, "local"));
    try {
      expect(addBot({ ...bot, tools: ["Read", "Bash"] }, config).ok).toBe(true);
    } finally {
      restore?.();
    }
  });

  test("fenced にした名前でも、版が無いと確かめられれば足せる", () => {
    const fresh = place();
    fresh.settingsFile = join(fresh.agentsDir, "..", "config.json");
    setAccess(fresh.settingsFile, "fenced");
    expect(addBot(bot, fresh).ok).toBe(true);
    const { config } = added();
    writeFileSync(config.settingsFile, JSON.stringify({ bots: { other: { access: "fenced" } } }));
    expect(addBot({ ...bot, name: "other" }, config).ok).toBe(true);
  });

  test.each(["none", "read", "write"])("前の版の access: %s が残る bot は、道具が絞られないので tools も変えられる", (access) => {
    const { config, read } = added();
    setAccess(config.settingsFile, access);
    expect(editBot({ name: "haiku-maker", tools: ["Read", "Bash"] }, config).ok).toBe(true);
    expect(parseAgentFile(read(), "local/haiku-maker.md").tools).toEqual(["Read", "Bash"]);
  });

  test("指示を置き換えるときは、役割の見出しが要る。見出しの無い前からの定義も、説明は直せて、前の版に戻せる", () => {
    const { config, file, read, first } = added();
    const result = editBot({ name: "haiku-maker", instructions: "俳句を2つ返す。" }, config);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("## 役割");
    expect(read()).toBe(first);

    const old = definitionOf({ ...bot, instructions: "俳句を1つ返す。" });
    writeFileSync(file, old);
    expect(editBot({ name: "haiku-maker", description: "俳句の係" }, config).ok).toBe(true);
    expect(restoreBot("haiku-maker", undefined, config).ok).toBe(true);
    expect(read()).toBe(old);
  });

  test("版を残せないときは、直さず消さない", () => {
    const { config, file, first, read } = added();
    writeFileSync(join(config.agentsDir, "local", ".git", "info", "exclude"), "other.md\n");
    const other = join(config.agentsDir, "local", "other.md");
    writeFileSync(other, definitionOf({ ...bot, name: "other" }));
    expect(editBot({ name: "other", instructions: changed }, config).ok).toBe(false);
    expect(removeBot("other", config, idle).ok).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect([read(), existsSync(file)]).toEqual([first, true]);
  });
});

describe("足した bot の定義は、ファイルへ直接は書けない", () => {
  // 実際の配置。定義の置き場は、本体の checkout の .claude/agents。
  const home = mkdtempSync(join(tmpdir(), "cos-home-"));
  const config = loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: ROOT });
  const kept = keptPlaces(config, join(home, "claude"));
  const file = join(config.agentsDir, "local", "haiku-maker.md");

  test.each(["Write", "Edit"])("%s を止める", (tool) => {
    expect(fileViolation(tool, { file_path: file, content: "x", old_string: "a", new_string: "b" }, config.space, kept)).toBeString();
  });
  test.each([`rm ${file}`, `mv ${file} /tmp/x.md`, `echo x > ${file}`, `sed -i '' s/a/b/ ${file}`])("%s を止める", (command) => {
    expect(commandViolation(command, config.space, kept)).toBeString();
  });
});
