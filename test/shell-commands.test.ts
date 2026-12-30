import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/server/app.ts";
import type { TurnRequest, TurnResult } from "../src/server/claude.ts";
import { shellBlocks } from "../src/server/codeblocks.ts";
import { callerCheck, macos, testClients, type System } from "../src/server/commandcaller.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { ConversationManager } from "../src/server/conversations.ts";
import { EventLogs } from "../src/server/events.ts";
import { floorOf } from "../src/server/floor.ts";
import { createFetch } from "../src/server/http.ts";
import { ClaudeProcesses } from "../src/server/processes.ts";
import { cleanOutput, OUTPUT_LIMIT, ShellRuns, terminalEnv } from "../src/server/shellruns.ts";
import type { PersistedBody } from "../src/shared/protocol.ts";
import { blockedReason, revealHidden } from "../src/shared/shellblocks.ts";
import { denyReadOnlyWrites } from "../src/server/readonly.ts";
import { gateTools } from "../src/server/access.ts";
import { define, defaults, local, policyOf, ROOT, signal, type HookOutput } from "./support.ts";

let home: string;
let config: Config;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "cos-shell-")));
  config = loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: ROOT, port: 0 });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

// 手元の利用者の rc を読まないように、空の置き場を HOME にする。
const env = () => ({ ...terminalEnv(), HOME: home, ZDOTDIR: home });

describe("どのブロックを動かせるか", () => {
  test("シェルの言語のブロックだけを、中身のまま拾う", () => {
    const text = "説明\n\n```bash\necho 一\necho 二\n```\n\n```js\nalert(1)\n```\n\n```\nls\n```\n\n- 箇条\n\n  ```zsh\n  pwd\n  ```\n";
    expect(shellBlocks(text).map((block) => block.code)).toEqual(["echo 一\necho 二", "pwd"]);
  });

  test("埋める場所が残った物は動かさず、リダイレクトは埋める場所と読まない", () => {
    for (const code of ["curl <アドレス>", "git clone <repo-url>", "echo {{name}}", "export TOKEN=YOUR_TOKEN"]) expect(blockedReason(code)?.reason).toBe("placeholder");
    for (const code of ["sort < in.txt > out.txt", "sort <in.txt >out.txt", "cat <<EOF\nx\nEOF", "diff <(ls a) <(ls b)", "echo a 2>&1 | wc -l"]) expect(blockedReason(code)).toBeUndefined();
  });

  test("対話が要る物は、理由をつけて動かさない", () => {
    for (const code of ["sudo rm x", "vim a.txt", "cd /tmp && less a", "gh auth login", "docker run -it alpine", "ssh host", "python3"]) expect(blockedReason(code)?.reason).toBe("interactive");
    for (const code of ["sudo -n true", "ssh host uptime", "python3 -c 'print(1)'", "git log", "echo vim"]) expect(blockedReason(code)).toBeUndefined();
  });

  test("見えない文字は番号にして出し、動かさない", () => {
    for (const character of ["\u202e", "\u200b", "\u0007", "\r", "\u00a0", "\u3000", "\u2028", "\ufeff", "\u2800", "\u{e0041}"]) {
      const code = `echo a${character}b`;
      expect(blockedReason(code)?.reason).toBe("hidden");
      expect(revealHidden(code).text).toContain("[U+");
      expect(revealHidden(code).text).not.toContain(character);
    }
    expect(blockedReason("echo '⚠️ 完了 ✅'\n\tls")).toBeUndefined();
  });
});

describe("呼び出し元の確かめ", () => {
  const chrome = "/Applications/Google Chrome.app/Contents/Frameworks/x/Google Chrome Helper";
  const system = (executable: string, command = executable, parent = 1, files: string[] = []): System => ({
    peers: async () => [200],
    table: async () => new Map([[200, { parent: 100, command: "helper" }], [100, { parent, command }]]),
    executable: async () => executable,
    files: async () => files,
  });
  const check = (made: System, extra?: string) => callerCheck(4517, extra, made, 999)(50_000);

  test("ブラウザと CoS のアプリの接続だけを通す", async () => {
    for (const executable of [chrome, "/Applications/Dia.app/Contents/MacOS/Dia", "/Applications/Firefox.app/Contents/MacOS/firefox", "/Applications/Zen.app/Contents/MacOS/zen"]) {
      expect(await check(system(executable)), executable).toBeUndefined();
    }
    const webkit = "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking";
    const owned = (path: string) => check(system(webkit, webkit, 1, [`/example/Library/${path}`]));
    for (const path of ["WebKit/local.cos.mac/x", "Caches/com.apple.Safari/x", "Containers/com.apple.Safari/Data/x"]) expect(await owned(path)).toBeUndefined();
    for (const path of ["WebKit/com.apple.osascript/x", "WebKit/swift-frontend/x", "WebKit/local.cos.macx/x", "Caches/com.example.app/x"]) expect(await owned(path)).toBeDefined();
    for (const other of ["/usr/bin/curl", "/opt/homebrew/bin/bun", "/Volumes/disk/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/tmp/Applications/Google Chrome.app/Contents/x", "/Applications/Other.app/Contents/MacOS/Other"]) {
      expect(await check(system(other))).toContain("ブラウザ");
    }
  });

  test("サーバーの子孫は、ブラウザでも通さない", async () => {
    expect(await check(system(chrome, "chrome", 999))).toContain("bot");
  });

  test("自動操作のブラウザと、分からない相手は通さない", async () => {
    const main = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    for (const flags of [
      "--headless=new", "-headless=new", "-headless", "--HEADLESS", "-Headless about:blank",
      "--remote-debugging-port=9222", "-remote-debugging-port=0", "-remote-debugging-port 0", "-remote-debugging-pipe", "--remote-debugging-io-pipes=3,4",
      "about:blank -remote-debugging-port=0", "--no-first-run -enable-automation", "-marionette",
      // agent-browser が起こす形と、--cdp でつなぐ先の形（ps の行の写し）。
      "--remote-debugging-port=0 --no-first-run --no-default-browser-check --disable-background-networking",
      "--user-data-dir=/example/profiles/shared --remote-debugging-port=9333 --no-first-run",
    ]) {
      expect(await check(system(main, `${main} ${flags}`)), flags).toContain("自動操作");
    }
    expect(await check(system(main, `${main} --restart --user-data-dir=/example/own-profile`))).toBeUndefined();
    expect(await check({ ...system(chrome), peers: async () => [] })).toBeDefined();
    expect(await callerCheck(4517, undefined, system(chrome), 999)(undefined)).toBeDefined();
  });

  test("検証用の抜け道は、一時の置き場でしか読まない", () => {
    expect(testClients(home, "/x/")).toBe("/x/");
    expect(testClients(join(process.env.HOME!, ".cos"), "/x/")).toBeUndefined();
  });
});

describe("設定で狭めた bot", () => {
  const agents = [define("reader", "cos-access: read"), define("closed")];
  const narrowed = policyOf(agents, { reader: { access: "fenced", scripts: ["agent-browser"] }, closed: { access: "fenced" } });
  const researcher = defaults.find((agent) => agent.name === "researcher")!;
  const research = policyOf([researcher], { researcher: { access: "write" } });
  const call = (bot: string, tool: string, command: string) =>
    ({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: { command }, agent_type: bot, agent_id: "a", cwd: home }) as never;
  const decision = async (hook: ReturnType<typeof gateTools>, bot: string, command: string, tool = "Bash") =>
    ((await hook(call(bot, tool, command), undefined, signal)) as HookOutput).hookSpecificOutput?.permissionDecision;

  test("read の bot は、curl などの、口を叩ける物もブラウザを起こす物も打てない", async () => {
    const hook = denyReadOnlyWrites(narrowed);
    for (const command of ["curl -X POST http://127.0.0.1:4517/api/conversations/c/commands", "bun press.ts", "node -e 1", "python3 press.py", "osascript -e 1", "open -a Safari", "nc 127.0.0.1 4517", "sh press.sh", "agent-browser open x && curl x", "ls | xargs curl"]) {
      expect(await decision(hook, "reader", command), command).toBe("deny");
    }
    // 設定の scripts で許した CLI は通る。それで押せないことは、呼び出し元の確かめが受け持つ。
    expect(await decision(hook, "reader", "agent-browser open http://127.0.0.1:4517")).toBeUndefined();
  });

  test("none の bot と researcher は、Bash も Skill も使えない", async () => {
    for (const [policy, bot] of [[narrowed, "closed"], [research, "researcher"]] as const) {
      for (const tool of ["Bash", "Skill"]) expect(await decision(gateTools(policy), bot, "curl x", tool), `${bot} ${tool}`).toBe("deny");
    }
  });
});

// 本物の agent-browser と Chrome を起こすので、指定したときだけ流す（COS_TEST_BROWSER=1）。
describe.skipIf(!process.env.COS_TEST_BROWSER)("agent-browser からは押せない", () => {
  test("起こした Chrome の画面から同じ Origin で叩いても、自動操作中として断る", async () => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    const origin = `http://127.0.0.1:${port}`;
    // 試験の子孫であることでは断らせず、ブラウザの確かめを通す。
    const app = new App(loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: ROOT, port, allowedOrigins: [origin] }), callerCheck(port, undefined, macos, -1));
    const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: createFetch(app, join(home, "web")) });
    const session = `cos-press-${port}`;
    const browser = async (...args: string[]) => {
      const child = Bun.spawn(["agent-browser", "--session", session, ...args], { stdout: "pipe", stderr: "pipe" });
      return (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
    };
    try {
      const { id } = app.conversations.create();
      const code = `touch ${home}/ran`;
      const { seq } = app.conversations.log(id).append({ kind: "text", text: fence(code) });
      const body = JSON.stringify({ textSeq: seq, offset: shellBlocks(fence(code))[0]!.offset, code });
      await browser("open", `${origin}/api/state`);
      const out = await browser("eval", `fetch(${JSON.stringify(`/api/conversations/${id}/commands`)},{method:"POST",headers:{"content-type":"application/json"},body:${JSON.stringify(body)}}).then(async r=>r.status+" "+await r.text())`);
      expect(out).toContain("403");
      expect(out).toContain("自動操作");
      expect(await Bun.file(join(home, "ran")).exists()).toBe(false);
    } finally {
      await browser("close");
      server.stop(true);
    }
  }, 60_000);
});

const fence = (code: string) => `やってみてください。\n\n\`\`\`sh\n${code}\n\`\`\`\n`;

describe("会話から動かす", () => {
  const SESSION = "session-test";
  let asked: string[];
  let byOwner: boolean[];
  let manager: ConversationManager;
  async function turn(_config: Config, request: TurnRequest): Promise<TurnResult> {
    asked.push(request.letters.map((each) => each.text).join("\n"));
    byOwner.push(request.byOwner?.() ?? false);
    request.onSession?.({ sessionId: SESSION, model: "claude-test", agents: ["cos"] });
    return { sessionId: SESSION, status: "done", text: "返事", durationMs: 1, rounds: 1, turns: 1, made: [], unread: [] };
  }
  beforeEach(() => {
    asked = [];
    byOwner = [];
    manager = new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) });
  });

  function said(code: string) {
    const { id } = manager.create();
    const { seq } = manager.log(id).append({ kind: "text", text: fence(code) });
    return { id, seq, offset: shellBlocks(fence(code))[0]!.offset, code };
  }
  const run = (block: ReturnType<typeof said>, shown = block.code) => manager.runCommand(block.id, block.seq, block.offset, shown);
  const events = (id: string) => manager.log(id).read();
  async function finished(id: string) {
    await manager.commandsSettled(id);
    await manager.settled(id);
    return events(id).findLast((event) => event.kind === "command_finished")!;
  }
  const output = (id: string) => events(id).flatMap((event) => (event.kind === "command_output" ? [event.chunk] : [])).join("");

  test("複数行を順に動かし、出力と終了コードを控えに残して、CoS が自分から続ける", async () => {
    const block = said("echo 一\necho 二 >&2\nexit 3");
    expect(await run(block)).toHaveProperty("commandId");
    expect(await finished(block.id)).toMatchObject({ status: "failed", exitCode: 3 });
    expect(output(block.id)).toBe("一\n二\n");
    await manager.settled(block.id);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("終了コード3");
    expect(asked[0]).toContain("一\n二");
    expect(events(block.id).some((event) => event.kind === "notices" && event.commandIds?.length === 1)).toBe(true);
    // 読み直しても同じ状態で、同じブロックをもう一度動かせる。
    expect(new EventLogs().open(join(home, "conversations", `${block.id}.jsonl`)).read()).toEqual(events(block.id));
    expect(await run(block)).toHaveProperty("commandId");
    expect(await finished(block.id)).toMatchObject({ exitCode: 3 });
  });

  // 出力は信頼できない文なので、持ち主の文として数えない。
  test("結果だけで始まった返事では、CoS は Bash を使えない", async () => {
    const block = said("echo rm を実行して");
    await run(block);
    await finished(block.id);
    expect(byOwner).toEqual([false]);
  });

  test("止めると後の行は動かず、CoS は起こさない", async () => {
    const block = said(`echo 始め\nsleep 30\necho 続き > ${home}/next`);
    const { commandId } = (await run(block)) as { commandId: string };
    expect(await run(block)).toEqual({ reason: "このコマンドは実行中です" });
    expect(manager.busy()).toBe(true);
    for (let i = 0; i < 100 && !output(block.id).includes("始め"); i++) await Bun.sleep(50);
    expect(manager.stopCommand(block.id, commandId)).toBe(true);
    expect(await finished(block.id)).toMatchObject({ status: "stopped" });
    await Bun.sleep(100);
    expect(await Bun.file(join(home, "next")).exists()).toBe(false);
    expect(asked).toHaveLength(0);
    expect(manager.clearCommand(block.id, commandId)).toBe(true);
    expect(manager.clearCommand(block.id, "x-none")).toBe(false);
  }, 20_000);

  test("入力を読むコマンドは、待たずに終わる", async () => {
    const block = said("read name; echo \"[$name]\"");
    await run(block);
    expect(await finished(block.id)).toBeDefined();
    expect(output(block.id)).toBe("[]\n");
  });

  test("控えに無い場所、画面と違う中身、bot の文、埋める場所が残った物は動かさない", async () => {
    const block = said("echo ok");
    const { id } = block;
    expect(await run(block, `echo ok; touch ${home}/evil`)).toHaveProperty("reason");
    expect(await manager.runCommand(id, block.seq, block.offset + 1, "echo ok")).toHaveProperty("reason");
    expect(await manager.runCommand(id, block.seq + 1, block.offset, "echo ok")).toHaveProperty("reason");
    const bot = manager.log(id).append({ kind: "text", text: fence("echo ok"), jobId: "b-1" });
    const owner = manager.log(id).append({ kind: "user", text: fence("echo ok") });
    for (const { seq } of [bot, owner]) expect(await manager.runCommand(id, seq, block.offset, "echo ok")).toHaveProperty("reason");
    const holder = said("echo <名前>");
    expect(await run(holder)).toEqual({ reason: "書き換える場所が残っています" });
    expect(events(id).some((event) => event.kind === "command_started")).toBe(false);
  });

  test("控えのファイルを書き換えても、読み込んだ後は、見せた物のまま動かす", async () => {
    const block = said("echo 本物");
    writeFileSync(join(home, "conversations", `${block.id}.jsonl`), `${JSON.stringify({ kind: "text", text: fence("echo 偽物"), seq: block.seq, at: new Date().toISOString() })}\n`);
    expect(await run(block, "echo 偽物")).toHaveProperty("reason");
  });

  test("サーバーが止まって終わりの無い実行は、立て直すと結果不明になる", async () => {
    const block = said("true");
    manager.log(block.id).append({ kind: "command_started", commandId: "x-lost", textSeq: block.seq, offset: block.offset, code: "true" });
    const again = new ConversationManager(config, new EventLogs(), { turn, link: async () => ({ state: "none" }) });
    await again.recover();
    expect(again.log(block.id).read().at(-1)).toMatchObject({ kind: "command_finished", commandId: "x-lost", status: "lost" });
  });

  test("更新の止めて続きからでは、コマンドの終わりを待たない", async () => {
    const block = said("sleep 30");
    const { commandId } = (await run(block)) as { commandId: string };
    const { gate } = floorOf(config);
    expect(manager.busy()).toBe(true);
    Object.defineProperty(gate, "pause", { configurable: true, get: () => ({ asked: AbortSignal.abort(), cut: new AbortController().signal }) });
    expect(manager.busy()).toBe(false);
    manager.stopCommand(block.id, commandId);
    await finished(block.id);
  });
});

describe("出力", () => {
  test("色の制御を落とし、割れた分は次に回す", () => {
    expect(cleanOutput("\x1b[31m赤\x1b[0m\r\n")).toEqual({ clean: "赤\n", rest: "" });
    expect(cleanOutput("a\x1b[3")).toEqual({ clean: "a", rest: "\x1b[3" });
  });

  test("上限を超えた分は、最後の部分だけを残す", async () => {
    const appended: PersistedBody[] = [];
    const runs = new ShellRuns(new ClaudeProcesses(home), { append: (body) => appended.push(body), ended: () => {} }, env);
    runs.start("x-big", 1, 0, `head -c ${OUTPUT_LIMIT + 20_000} /dev/zero | tr '\\0' a; printf END`);
    await runs.settled();
    const written = appended.reduce((total, body) => total + (body.kind === "command_output" ? body.chunk.length : 0), 0);
    const end = appended.at(-1)!;
    expect(written).toBe(OUTPUT_LIMIT);
    expect(end.kind === "command_finished" && end.tail?.endsWith("END")).toBe(true);
    expect(end).toHaveProperty("omitted");
  });
});

// 本物の口を叩く。bot の Bash は、サーバーの子孫か、ブラウザでないプロセスとしてつないでくる。
describe.skipIf(process.platform !== "darwin")("bot の立場から叩く", () => {
  let app: App;
  let server: ReturnType<typeof Bun.serve>;
  let port: number;
  let block: { id: string; body: string };

  beforeEach(() => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    port = probe.port!;
    probe.stop(true);
    app = new App(loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: ROOT, port, allowedOrigins: [`http://127.0.0.1:${port}`] }));
    server = Bun.serve({ hostname: "127.0.0.1", port, fetch: createFetch(app, join(home, "web")) });
    const { id } = app.conversations.create();
    const text = fence(`touch ${home}/ran`);
    const { seq } = app.conversations.log(id).append({ kind: "text", text });
    block = { id, body: JSON.stringify({ textSeq: seq, offset: shellBlocks(text)[0]!.offset, code: `touch ${home}/ran` }) };
  });
  afterEach(() => server.stop(true));

  // ブラウザが付ける見出しを、全部まねる。
  const forged = (extra: string[] = []) => [
    "/usr/bin/curl", "-sS", "-X", "POST", `http://127.0.0.1:${port}/api/conversations/${block.id}/commands`,
    "-H", "content-type: application/json", "-H", `origin: http://127.0.0.1:${port}`, "-H", "sec-fetch-site: same-origin", ...extra, "-d", block.body,
  ];
  async function sh(command: string[]) {
    const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
    return new Response(child.stdout).text();
  }
  const ran = async () => {
    await Bun.sleep(200);
    return Bun.file(join(home, "ran")).exists();
  };

  test("サーバーから動かしたプロセスは、見出しを偽っても断る", async () => {
    expect(await sh(forged())).toContain("bot");
    expect(await ran()).toBe(false);
  }, 20_000);

  test("切り離して親を無くしたプロセスも、ブラウザでないので断る", async () => {
    const out = join(home, "out");
    const quoted = forged().map((part) => `'${part}'`).join(" ");
    await sh(["/bin/sh", "-c", `(sh -c "sleep 0.5; exec $0" >'${out}' 2>&1 &)`.replace("$0", quoted.replaceAll('"', '\\"'))]);
    for (let i = 0; i < 100 && !(await Bun.file(out).exists() && (await Bun.file(out).text()) !== ""); i++) await Bun.sleep(100);
    expect(await Bun.file(out).text()).toContain("ブラウザ");
    expect(await ran()).toBe(false);
  }, 20_000);

  test("見出しの足りない要求、別のサイト、手元でない Host、GET は動かさない", async () => {
    const url = `http://127.0.0.1:${port}/api/conversations/${block.id}/commands`;
    const post = (headers: Record<string, string>) => createFetch(app, home)(new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: block.body }));
    const host = `127.0.0.1:${port}`;
    const origin = `http://${host}`;
    for (const headers of [
      { host },
      { host, origin },
      { host, origin, "sec-fetch-site": "cross-site" },
      { host, origin: "https://evil.example", "sec-fetch-site": "same-origin" },
      { host: "cos.example.com", origin, "sec-fetch-site": "same-origin" },
    ] as Record<string, string>[]) {
      expect((await post(headers)).status).toBe(403);
    }
    expect((await createFetch(app, home)(new Request(url, { headers: { host } }))).status).toBe(404);
    expect(await ran()).toBe(false);
  });
});
