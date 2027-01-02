import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentPolicy, type TurnRequest } from "../src/server/claude.ts";
import { CONFINED } from "../scripts/update/confine.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { installConfine } from "../src/server/confine.ts";
import { providersDir } from "../src/server/guard.ts";
import { ModelChoices } from "../src/server/models.ts";
import { CODEX_VERSION, codexRuntime } from "../src/server/runtimes/codex.ts";
import { drive } from "../src/server/runtimes/drive.ts";
import type { EventBody } from "../src/shared/protocol.ts";
import { ROOT } from "./support.ts";

// 1番ごとに偽の codex を数回起こすので、更新役の隔離で混んでいても既定の5秒で落ちないようにする。
setDefaultTimeout(30_000);

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function place(mode: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cos-codex-"));
  roots.push(dir);
  const agents = join(dir, "repo", ".claude", "agents");
  const bin = join(dir, "bin");
  const login = join(dir, "login");
  for (const path of [agents, bin, login]) mkdirSync(path, { recursive: true });
  cpSync(join(ROOT, ".claude", "agents", "cos.md"), join(agents, "cos.md"));
  writeFileSync(join(agents, "plain.md"), "---\nname: plain\ndescription: 試験用の仕事をする。\n---\n\n## 役割\n\n試験用。\n");
  for (const role of ["verifyr:verify", "readr:read", "manager:manage"]) {
    const [name, access] = role.split(":");
    writeFileSync(join(agents, `${name}.md`), `---\nname: ${name}\ndescription: 試験用の仕事をする。\ncos-access: ${access}\ntools: Bash, Read\n---\n\n## 役割\n\n試験用。\n`);
  }
  writeFileSync(join(dir, "config.json"), JSON.stringify({ bots: { verifyr: { access: "fenced" }, readr: { access: "fenced" }, manager: { access: "fenced" } } }));
  writeFileSync(join(login, "auth.json"), "{}");
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${join(ROOT, "test", "fake-codex.ts")}' '${dir}' "$@"\n`);
  chmodSync(join(bin, "codex"), 0o755);
  writeFileSync(join(dir, "mode.json"), JSON.stringify(mode));
  const config = loadConfig({ home: join(dir, "home"), space: join(dir, "space"), settingsFile: join(dir, "config.json"), agentsRoot: join(dir, "repo"), agentsDir: agents, camHome: undefined, model: "sonnet", effort: undefined, botModel: undefined, tracker: undefined, bashGuard: undefined });
  mkdirSync(config.space, { recursive: true });
  const runtime = codexRuntime({ loginHome: () => login, path: () => bin });
  const seen = () => (existsSync(join(dir, "seen.jsonl")) ? readFileSync(join(dir, "seen.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  const run = async (text: string, patch: Partial<TurnRequest> = {}, resume?: string) => {
    const events: EventBody[] = [];
    const request: TurnRequest = { bot: "plain", id: "b-1", policy: currentPolicy(config), letters: [{ id: "l-1", text }], signal: new AbortController().signal, onEvent: (event) => events.push(event), chosen: { provider: "codex" }, byOwner: () => true, ...patch };
    const result = await drive(config, "Codex", runtime, request, resume);
    return { result, events };
  };
  return { dir, config, runtime, run, seen, login };
}

const called = (events: EventBody[]) => events.flatMap((event) => (event.kind === "tool_call" ? [event.name] : []));

describe("codex の起こし方", () => {
  test("利用者の置き場を使わず、組み込みの道具を切り、hook を信頼してから番を始める", async () => {
    const at = place();
    process.env.OPENAI_API_KEY = "k";
    const { result } = await at.run("こんにちは");
    delete process.env.OPENAI_API_KEY;
    expect(result).toMatchObject({ status: "done", text: "こんにちは", sessionId: "thread-1" });
    const home = join(providersDir(at.config.home), "codex");
    const starts = at.seen().filter((entry) => entry.args);
    expect(starts.at(-1)).toMatchObject({ home, userHome: join(home, "user"), env: ["CODEX_HOME"] });
    const args: string[] = starts.at(-1).args;
    for (const word of ["shell_tool", "unified_exec", "multi_agent", "apps", "plugins", "memories", "view_image"]) expect(args[args.indexOf(word) - 1]).toBe("--disable");
    expect(args.find((arg) => arg.startsWith("hooks.PreToolUse"))).toContain('onFailure="block"');
    expect(args.find((arg) => arg.startsWith("hooks.state"))).toContain("sha256:fake");
    expect(readlinkSync(join(home, "auth.json"))).toBe(join(at.login, "auth.json"));
    const [model] = JSON.parse(readFileSync(join(home, "models.json"), "utf8")).models;
    expect(model).toMatchObject({ tool_mode: "direct", multi_agent_version: "disabled", shell_type: "disabled", experimental_supported_tools: [], apply_patch_tool_type: null });
    const opened = at.seen().find((entry) => entry.method === "thread/start").params;
    expect(opened).toMatchObject({ approvalPolicy: "never", sandbox: "read-only", cwd: join(home, "cwd") });
    expect(opened.developerInstructions).toContain(at.config.space);
    expect(opened.dynamicTools.map(({ name }: { name: string }) => name)).toEqual(["cos_shell", "cos_read", "cos_write", "cos_edit"]);
  });

  test("続きは、指定を渡し直して同じ会話を開く", async () => {
    const at = place();
    await at.run("1通目");
    const { result } = await at.run("2通目", {}, "thread-1");
    expect(result).toMatchObject({ status: "done", sessionId: "thread-1" });
    expect(at.seen().find((entry) => entry.method === "thread/resume").params).toMatchObject({ threadId: "thread-1", approvalPolicy: "never", sandbox: "read-only" });
  });

  test.each([
    ["hook が信頼されない", { untrusted: true }, "信頼済み"],
    ["知らない MCP がある", { mcp: true }, "MCP"],
    ["sandbox が掛からない", { open: true }, "sandbox"],
  ])("番を始めない: %s", async (_label, mode, reason) => {
    const at = place(mode);
    const { result } = await at.run("こんにちは");
    expect(result.status).toBe("error");
    expect(result.detail).toContain(reason);
    expect(at.seen().some((entry) => entry.method === "turn/start")).toBe(false);
  });

  test("作業場所の設定の hook と deny があれば、起こさない", async () => {
    const at = place();
    mkdirSync(join(at.config.space, ".claude"), { recursive: true });
    writeFileSync(join(at.config.space, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash"] } }));
    const { result } = await at.run("こんにちは");
    expect(result.detail).toContain("settings.json");
    expect(at.seen()).toEqual([]);
  });

  test.each([
    ["版が違う", { version: "0.175.0" }, "missing"],
    ["API の鍵のログイン", { account: "apiKey" }, "logged_out"],
    ["枠を使い切っている", { full: true }, "usage_limit"],
  ])("使えない理由を返す: %s", async (_label, mode, kind) => {
    const { result } = await place(mode).run("こんにちは");
    expect(result.trouble?.kind).toBe(kind as "missing");
  });

  test("ログインが無ければ、リンクを作らずにログイン切れを返す", async () => {
    const at = place();
    rmSync(join(at.login, "auth.json"));
    const { result } = await at.run("こんにちは");
    expect(result.trouble?.kind).toBe("logged_out");
    expect(lstatSync(join(providersDir(at.config.home), "codex", "auth.json"), { throwIfNoEntry: false })).toBeUndefined();
  });

  test("置き場に足された設定は消し、差し替えられたログインのリンクは張り直す", async () => {
    const at = place();
    await at.run("1通目");
    const home = join(providersDir(at.config.home), "codex");
    writeFileSync(join(home, "config.toml"), 'notify = ["x"]');
    writeFileSync(join(home, "models.json"), "{}");
    rmSync(join(home, "auth.json"));
    symlinkSync(join(at.dir, "other.json"), join(home, "auth.json"));
    expect((await at.run("2通目")).result.status).toBe("done");
    expect(existsSync(join(home, "config.toml"))).toBe(false);
    expect(readFileSync(join(home, "models.json"), "utf8")).toContain('"tool_mode":"direct"');
    expect(readlinkSync(join(home, "auth.json"))).toBe(join(at.login, "auth.json"));
  });

  test("置き場がリンクに差し替えられていても、リンクの先は消さない", async () => {
    const at = place();
    await at.run("1通目");
    const home = join(providersDir(at.config.home), "codex");
    const outside = join(at.dir, "outside");
    mkdirSync(join(outside, ".agents"), { recursive: true });
    writeFileSync(join(outside, "config.toml"), "利用者の設定");
    for (const name of ["user", "cwd"]) {
      rmSync(join(home, name), { recursive: true, force: true });
      symlinkSync(outside, join(home, name));
    }
    expect((await at.run("2通目")).result.status).toBe("done");
    rmSync(home, { recursive: true, force: true });
    symlinkSync(outside, home);
    expect((await at.run("3通目")).result.status).toBe("done");
    expect(existsSync(join(outside, ".agents"))).toBe(true);
    expect(readFileSync(join(outside, "config.toml"), "utf8")).toBe("利用者の設定");
  });

  test("ログインのリンクが普通のファイルになっていたら、消さずに始めない", async () => {
    const at = place();
    await at.run("1通目");
    const login = join(providersDir(at.config.home), "codex", "auth.json");
    rmSync(login);
    writeFileSync(login, "新しいログイン");
    const { result } = await at.run("2通目");
    expect(result.trouble?.kind).toBe("logged_out");
    expect(readFileSync(login, "utf8")).toBe("新しいログイン");
  });

  test("番の途中の利用上限と認証切れを見分ける", async () => {
    const at = place();
    expect((await at.run("limit")).result).toMatchObject({ status: "usage_limit", limit: { resetsAt: 2_000_000_000 } });
    expect((await at.run("expired")).result.trouble?.kind).toBe("logged_out");
    expect((await at.run("die")).result).toMatchObject({ status: "error" });
  });

  test("一覧は、隠したモデルと、CoS に無い effort を出さない", async () => {
    const at = place();
    expect(await at.runtime.list(at.config)).toEqual({ models: [{ value: "m1", label: "M1", efforts: ["low"] }], defaultModel: "m1" });
  });

  test("版の定数は、調査の版と同じ", () => {
    expect(readFileSync(join(ROOT, "docs", "providers", "codex.md"), "utf8")).toContain(CODEX_VERSION);
  });
});

describe("道具", () => {
  test("コマンドとファイルは、柵を通してからサーバーが動かす", async () => {
    const at = place();
    const shell = await at.run("run echo hello && pwd");
    expect(shell.result.text).toContain("ok: hello");
    expect(shell.result.text).toContain("/space");
    expect(called(shell.events)).toEqual(["Bash"]);
    const file = join(at.config.space, "note", "a.txt");
    expect((await at.run(`tool cos_write ${JSON.stringify({ file_path: file, content: "one two one" })}`)).result.text).toStartWith("ok:");
    expect((await at.run(`tool cos_edit ${JSON.stringify({ file_path: file, old_string: "one", new_string: "1" })}`)).result.text).toContain("2 か所");
    await at.run(`tool cos_edit ${JSON.stringify({ file_path: file, old_string: "two", new_string: "$&2" })}`);
    expect((await at.run(`tool cos_read ${JSON.stringify({ file_path: file })}`)).result.text).toBe("ok: 1\tone $&2 one");
  });

  test("柵が断った操作は、動かさず、理由を道具の結果にする", async () => {
    const at = place();
    const target = join(providersDir(at.config.home), "codex", "hook.js");
    const { result, events } = await at.run(`tool cos_write ${JSON.stringify({ file_path: target, content: "" })}`);
    expect(result.text).toStartWith("ng: CoS の決まりで止めました");
    expect(events.find((event) => event.kind === "tool_result")).toMatchObject({ isError: true });
    expect(readFileSync(target, "utf8")).toContain("cos_");
  });

  test("渡していない道具の名前は断る", async () => {
    expect((await place().run("tool apply_patch {}")).result.text).toStartWith("ng:");
  });

  test("知らせだけで始まった返事の CoS は、コマンドを動かせない", async () => {
    const at = place();
    const marker = join(at.config.space, "marker");
    const { result } = await at.run(`run touch ${marker}`, { bot: "cos", byOwner: () => false });
    expect(result.text).toStartWith("ng:");
    expect(existsSync(marker)).toBe(false);
  });

  test("止めると、動いているコマンドも止める", async () => {
    const at = place();
    const abort = new AbortController();
    const marker = join(at.config.space, "late");
    setTimeout(() => abort.abort(), 1500);
    const { result } = await at.run(`run sleep 3; touch ${marker}`, { signal: abort.signal });
    expect(result.status).toBe("aborted");
    await Bun.sleep(2500);
    expect(existsSync(marker)).toBe(false);
  }, 15_000);
});

describe("選んでいないとき", () => {
  test("画面を開いても、codex を起こさず、置き場も作らない。選ぶと一覧を取る", async () => {
    const at = place();
    const models = new ModelChoices(at.config, async () => [], { codex: at.runtime });
    await models.settings();
    await models.botSettings([]);
    expect(at.seen()).toEqual([]);
    expect(existsSync(join(providersDir(at.config.home), "codex"))).toBe(false);
    expect(await models.choose({ provider: "codex" })).toBeUndefined();
    expect((await models.settings()).providers.find(({ id }) => id === "codex")!.models.map(({ value }) => value)).toEqual(["m1"]);
  });
});

// 更新役の隔離の中では、sandbox-exec をもう一度使えない。
describe.skipIf(process.platform !== "darwin" || process.env[CONFINED] !== undefined)("柵を掛けた bot", () => {
  test.each(["verifyr", "readr", "manager"])("読むコマンドは、包みを通って動く: %s", async (bot) => {
    const at = place();
    installConfine(at.config.home);
    const { result } = await at.run("run echo fenced-ok", { bot });
    expect(result.text).toBe("ok: fenced-ok");
  });

  test.each(["verifyr", "cos"])("パスを分けて書いても、置き場は書き換えられない: %s", async (bot) => {
    const at = place();
    installConfine(at.config.home);
    await at.run("こんにちは");
    const target = join(providersDir(at.config.home), "codex", "config.toml");
    await at.run(`run h='${at.config.home}'; echo x > $h/providers/codex/config.toml`, { bot });
    expect(existsSync(target)).toBe(false);
  });

  test.each(["verifyr", "cos"])("設定とモデルの控えは変わらず、ほかのファイルには書ける: %s", async (bot) => {
    const at = place();
    installConfine(at.config.home);
    const choice = join(at.config.home, "model-choice.json");
    mkdirSync(at.config.home, { recursive: true });
    writeFileSync(choice, "{}");
    const settings = readFileSync(at.config.settingsFile, "utf8");
    const free = join(at.dir, "free");
    const list = join(at.dir, "list");
    const script = join(at.dir, "append.sh");
    writeFileSync(list, `${[at.config.settingsFile, choice, free].join("\n")}\n`);
    writeFileSync(script, 'while read -r f; do echo more >> "$f"; done < "$1"\n');
    await at.run(`run sh '${script}' '${list}'`, { bot });
    expect(readFileSync(at.config.settingsFile, "utf8")).toBe(settings);
    expect(readFileSync(choice, "utf8")).toBe("{}");
    expect(readFileSync(free, "utf8")).toBe("more\n");
  });

  test("守る場所への書き込みは、包みが止める", async () => {
    const at = place();
    installConfine(at.config.home);
    const target = join(at.config.agentsRoot, ".claude-probe");
    const { result } = await at.run(`run p=.claude-probe; echo x > '${at.config.agentsRoot}/'$p`, { bot: "verifyr" });
    expect(result.text).toStartWith("ng:");
    expect(existsSync(target)).toBe(false);
  });
});
