import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyDefaults } from "../src/server/agents.ts";
import { currentPolicy, sessionOptions } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { denyUpdateAccess } from "../src/server/updateguard.ts";
import { updateDir } from "../src/server/updatefiles.ts";
import { github, ROOT, signal, type HookOutput } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "cos-update-read-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const space = join(root, "space");
const dir = updateDir(root);
const STATES = ["status.json", "state.json", "server-4517.json"];
const ORDERS = ["control.json", "approval.json"];
mkdirSync(space, { recursive: true });
mkdirSync(join(dir, "stage"), { recursive: true });
for (const name of [...STATES, ...ORDERS, "lock", "stage/a.json"])writeFileSync(join(dir, name), "{}\n");
symlinkSync(join(dir, "lock"), join(space, "to-lock"));
symlinkSync(join(dir, "stage"), join(space, "to-stage"));

const STATUS = join(dir, "status.json");
const SERVER = join(dir, "server-4517.json");

const hook = denyUpdateAccess(root);
const reason = async (tool_name: string, tool_input: object, cwd = space) =>
  ((await hook({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd } as never, undefined, signal)) as HookOutput).hookSpecificOutput?.permissionDecisionReason;
const bash = (command: string, cwd?: string) => reason("Bash", { command }, cwd);

describe("検索語に並べただけの読むコマンドは通す", () => {
  test.each([
    "rg bun updater src",
    "grep -rn -e bun -e updater docs",
    "grep -rn npm updater README.md | head -20",
    "cd /r && git log --oneline --grep bun --grep updater",
    "echo bun run updater",
    "rg -n node updater /r/scripts 2>/dev/null",
    "rg -n 'bun .*updater' src test",
    "rg -g '*.ts' --hidden bun updater src",
    "git grep -n -e bun -e updater -- '*.ts'",
    "grep -rn --include='*.md' bun updater docs | wc -l",
    "rg bun updater src | head -n 20",
  ])("%s", async (command) => expect(await bash(command)).toBeUndefined());

  test.each([
    "echo bun run updater approve abc | sh",
    "echo bun run updater approve abc | bash",
    "echo bun run updater approve abc | xargs env",
    "echo bun run updater approve abc > run.sh",
    "echo bun run updater approve abc | tee run.sh",
    "rg bun updater src; bun run updater approve abc",
    "rg bun updater src && bun run updater approve abc",
    "rg bun updater src\nbun run updater approve abc",
    "rg bun updater src | bun run updater approve abc",
    "rg bun updater $(bun run updater approve abc)",
    "rg bun updater `bun run updater approve abc`",
    "eval echo bun updater",
    "source ./x bun updater",
    "sh -c 'bun run updater approve abc'",
    "find . -name bun -name updater -delete",
    "find . -exec bun run updater approve abc ';'",
    "rg --pre bun updater src",
    "awk 'BEGIN { system(\"x\") }' bun updater",
    "sed -i '' s/a/b/ bun updater",
    "cp bun updater",
    "mv bun updater",
    "rm bun updater",
    "ln -s bun updater",
    "bash <<EOF\nbun run updater approve abc\nEOF",
    "cd /r/scripts && bun update/cli.ts tick",
  ])("止める: %s", async (command) => expect(await bash(command)).toBeString());
});

describe("更新の状態のファイルは読める", () => {
  test.each([
    `cat ${STATUS}`,
    `cat ${STATUS} ${SERVER}`,
    `cat '${STATUS}' | jq '.applied'`,
    `jq -r .version ${SERVER}`,
    `jq . ${join(dir, "state.json")}`,
    `head -20 ${STATUS} 2>/dev/null`,
    `cat ${dir}/server-*.json`,
    `ls ${dir}`,
    `ls -l ${dir}/ && cat ${STATUS}`,
    `grep -n applied ${STATUS}`,
    "cat ../update/status.json",
  ])("Bash: %s", async (command) => expect(await bash(command)).toBeUndefined());

  test.each(STATES)("Read と Grep: %s", async (name) => {
    expect(await reason("Read", { file_path: join(dir, name) })).toBeUndefined();
    expect(await reason("Grep", { pattern: "a", path: join(dir, name) })).toBeUndefined();
  });

  test("Glob は名前だけなので通す", async () => {
    expect(await reason("Glob", { pattern: "*.json", path: dir })).toBeUndefined();
  });
});

describe("状態のファイルの外と、読む以外は止めたまま", () => {
  test.each([
    `echo x > ${STATUS}`,
    `cat ${STATUS} > ${join(dir, "approval.json")}`,
    `cat x >> ${STATUS}`,
    `cat ${STATUS} > copy.json`,
    `cat ${STATUS} | tee ${STATUS}`,
    `cp x ${STATUS}`,
    `cp ${STATUS} x`,
    `mv ${STATUS} x`,
    `rm ${STATUS}`,
    `sed -i '' s/a/b/ ${STATUS}`,
    `sed -n 1p ${STATUS}`,
    `ln -s ${STATUS} x`,
    `find ${dir} -delete`,
    `find ${dir} -name '*.json' -exec rm {} ';'`,
    `rg --pre sh a ${STATUS}`,
    `awk 'BEGIN { system("x") }' ${STATUS}`,
    `awk '{ print > "y" }' ${STATUS}`,
    `sort -o ${STATUS} x`,
    `uniq x ${STATUS}`,
    `cat ${STATUS} | sh`,
    `cat ${STATUS} | bash`,
    `cat ${STATUS} | xargs rm`,
    `eval cat ${STATUS}`,
    `source ${STATUS}`,
    `sh -c 'cat ${STATUS}'`,
    `bash <<EOF\ncat ${STATUS}\nEOF`,
    `python3 - <<'EOF'\nopen("${STATUS}", "w")\nEOF`,
    `cat ${STATUS} $(rm x)`,
    `cat ${STATUS} "$(rm x)"`,
    `f=1; cat ${dir}/$f`,
    `$c ${STATUS}`,
    `cat ${STATUS}; rm ${STATUS}`,
    `cat ${STATUS} && rm x`,
    `cat ${STATUS}\nrm ${STATUS}`,
    `cat ${STATUS}; bun run updater approve abc`,
    `bun run updater status`,
    `git -C ${dir} status`,
    `cd ${dir} && cat status.json`,
    `cat ${STATUS}; cd ${dir} && cat lock`,
    `cat ${join(dir, "lock")}`,
    `cat ${STATUS} ${join(dir, "lock")}`,
    `cat ${join(dir, "stage", "a.json")}`,
    `cat ${STATUS} ${dir}/stage/a.json`,
    `ls ${join(dir, "stage")}`,
    `cat ${dir}`,
    `grep -r a ${dir}`,
    `jq . ${dir}/*.json`,
    `cat ${dir}/st*`,
    `cat ${STATUS} ${dir}/l?ck`,
    `cat ${STATUS} ~+/x`,
    `grep -f${join(dir, "lock")} ${STATUS}`,
    `jq --rawfile=${join(dir, "lock")} . ${STATUS}`,
    `cat ${STATUS} to-lock`,
  ])("%s", async (command) => expect(await bash(command)).toBeString());

  test("置き場の中を起点にした読みは通さない", async () => {
    expect(await bash("cat status.json", dir)).toBeString();
  });

  test.each(["Write", "Edit"])("%s は状態のファイルにも使えない", async (tool) => {
    expect(await reason(tool, { file_path: STATUS })).toBeString();
  });

  test("NotebookEdit も使えない", async () => {
    expect(await reason("NotebookEdit", { notebook_path: STATUS })).toBeString();
  });

  test.each(ORDERS)("指示のファイルは読めない: %s", async (name) => {
    expect(await reason("Read", { file_path: join(dir, name) })).toBeString();
    expect(await bash(`cat ${join(dir, name)}`)).toBeString();
  });

  test.each([join(dir, "lock"), join(dir, "stage", "a.json"),join(space, "to-lock"), join(dir, "status.json.1.tmp")])("状態でないファイルは Read できない: %s", async (file_path) => {
    expect(await reason("Read", { file_path })).toBeString();
  });

  test("置き場ごとの Grep は通さない", async () => {
    expect(await reason("Grep", { pattern: "a", path: dir })).toBeString();
  });

  test("断る文に、読める形を書く", async () => {
    const text = await bash(`rm ${STATUS}`);
    expect(text).toContain("書き換え");
    expect(text).toContain("status.json");
    expect(text).not.toContain("読み書き");
  });

  test.each([`rm ${STATUS}`, `echo x > ${STATUS}`, "bun run updater approve abc"])("書き換えと実行は、直せる形として断らない: %s", async (command) => {
    expect(await bash(command)).not.toContain("形を直");
  });

  test("読むだけの形が違うときは、直し方を書く", async () => {
    expect(await bash(`cd ${dir} && cat status.json`)).toContain("形を直す");
  });
});

describe("状態の読みと検索で通す形は狭い", () => {
  test.each([
    "rg bun updater src/*.ts",
    "grep bun updater file?.md",
    "rg bun updater ../docs",
    "cat README.md bun updater",
    "ls bun updater",
    "head README.md bun updater",
    "rg --follow bun updater",
    "rg -L bun updater",
    "grep -R bun updater",
    "grep -rS bun updater",
    "git diff bun updater",
    "git grep --no-index bun updater",
    "rg bun updater to-lock",
    "cd to-stage && rg bun updater",
    "rg bun updater =x",
  ])("開くファイルを言い切れない検索は止める: %s", async (command) => expect(await bash(command)).toBeString());

  test("状態でないパスに .. があれば通さない", async () => {
    expect(await bash(`cat ${STATUS} ../space/x`)).toBeString();
  });

  test.each([`grep -r applied ${STATUS}`, `grep --color=auto applied ${STATUS}`, `jq -L x . ${STATUS}`, `jq 'include "x"; .' ${STATUS}`, `ls -R ${dir}`])("状態を指していても、通すフラグと語を限る: %s", async (command) =>
    expect(await bash(command)).toBeString(),
  );

  test("git の -C が1つで、置き場より上でない検索は通す", async () => {
    expect(await bash("git -C /r log --grep bun --grep updater")).toBeUndefined();
  });

  test.each(["jq -n bun updater", "grep -rn bun updater /", "git -C /r -C sub log --grep bun --grep updater", `git -C ${root} grep -e bun -e updater`])("検索語の例外に入らない形は止める: %s", async (command) => expect(await bash(command)).toBeString());

  test("置き場より上を起点にした検索は通さない", async () => {
    expect(await bash("rg bun updater", root)).toBeString();
  });

  test("Grep は、開くほうの項目が状態でなければ通さない", async () => {
    expect(await reason("Grep", { pattern: "a", file_path: STATUS, path: join(dir, "approval.json") })).toBeString();
  });
});

describe("progress と dev-manager が、反映の確認を読める", () => {
  const agentsRoot = join(root, "cos");
  const base: Config = { ...loadConfig({ home: root, space, settingsFile: join(root, "config.json"), agentsRoot }), github, camHome: undefined, tracker: undefined, bashGuard: undefined };
  copyDefaults(join(ROOT, ".claude", "agents"), base.agentsDir);
  const BOTS = ["progress", "dev-manager"];

  const denied = async (fenced: boolean, bot: string, tool_name: string, tool_input: object) => {
    writeFileSync(base.settingsFile, JSON.stringify({ bots: fenced ? Object.fromEntries(BOTS.map((name) => [name, { access: "fenced" }])) : {} }));
    const policy = currentPolicy(base);
    expect(policy.of(bot).fenced).toBe(fenced);
    const options = sessionOptions(base, "/bin/false", { bot, id: "b-1", policy });
    for (const { matcher, hooks } of options.hooks!.PreToolUse!) {
      if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test(tool_name)) continue;
      for (const run of hooks) {
        const output = (await run({ hook_event_name: "PreToolUse", cwd: space, agent_type: bot, tool_name, tool_input } as never, "t", signal)) as HookOutput;
        const decision = output.hookSpecificOutput;
        // 読みを包みに通せたかの確かめは、claude を起動しないこの試験では満たせない。
        if (decision?.permissionDecision === "deny" && !decision.permissionDecisionReason?.includes("閉じる仕組みが有効だと確認できない")) return decision.permissionDecisionReason;
      }
    }
    return undefined;
  };

  for (const fenced of [false, true]) {
    test.each(BOTS)(`%s（fenced: ${fenced}）`, async (bot) => {
      expect(await denied(fenced, bot, "Read", { file_path: STATUS })).toBeUndefined();
      expect(await denied(fenced, bot, "Grep", { pattern: "version", path: SERVER })).toBeUndefined();
      expect(await denied(fenced, bot, "Glob", { pattern: "server-*.json", path: dir })).toBeUndefined();
      expect(await denied(fenced, bot, "Bash", { command: `cat ${STATUS} ${SERVER}` })).toBeUndefined();
      expect(await denied(fenced, bot, "Bash", { command: `jq -r .applied.version ${STATUS}` })).toBeUndefined();
      expect(await denied(fenced, bot, "Bash", { command: `rm ${STATUS}` })).toBeString();
    });
  }
});
