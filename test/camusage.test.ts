import { afterAll, describe, expect, spyOn, test } from "bun:test";
import type { HookCallback, query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentPolicy, runTurn } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { letter } from "../src/server/mail.ts";

const root = mkdtempSync(join(tmpdir(), "cos-camusage-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SESSION = "session-1";
const init = { type: "system", subtype: "init", session_id: SESSION, model: "m", agents: [], apiKeySource: "none", mcp_servers: [] };
const done = { type: "result", subtype: "success", is_error: false, result: "ok", num_turns: 1, session_id: SESSION };
const five = { utilization: 0.04, resetsAt: 1800010000, status: "allowed" };
const seven = { utilization: 0.07, resetsAt: 1800500000, status: "allowed" };
const limits = (unifiedWindows: object | undefined, status = "allowed") => ({ type: "rate_limit_event", rate_limit_info: { status, rateLimitType: "five_hour", resetsAt: five.resetsAt, unifiedWindows } });

let count = 0;
function fixture() {
  const dir = join(root, String(++count));
  const camHome = join(dir, "cam");
  // 本物の cam と同じく、プロファイルの projects は別の場所への symlink にする。
  mkdirSync(join(dir, "projects", "space"), { recursive: true });
  for (const profile of ["alpha", "beta"]) {
    mkdirSync(join(camHome, "profiles", profile), { recursive: true });
    symlinkSync(join(dir, "projects"), join(camHome, "profiles", profile, "projects"));
  }
  const config: Config = { ...loadConfig({ home: join(dir, "home"), space: join(dir, "space"), settingsFile: join(dir, "config.json"), agentsRoot: join(import.meta.dir, "..") }), camHome, statuslineDir: undefined, tracker: undefined, bashGuard: undefined };
  const transcript = (profile: string) => join(camHome, "profiles", profile, "projects", "space", `${SESSION}.jsonl`);
  return { dir, camHome, config, transcript, snapshots: join(camHome, "statusline") };
}

type Options = { hooks?: { UserPromptSubmit?: { hooks: HookCallback[] }[] } };

async function turn(config: Config, { profile = "alpha", transcript, messages, launcher = join(config.camHome ?? "/nowhere", "bin", profile), written = true }: { profile?: string; transcript: string; messages: object[]; launcher?: string; written?: boolean }) {
  const ask = (({ options }: { options: Options }) =>
    (async function* () {
      if (written) writeFileSync(transcript, "{}\n");
      for (const matcher of options.hooks?.UserPromptSubmit ?? []) {
        for (const hook of matcher.hooks) await hook({ hook_event_name: "UserPromptSubmit", session_id: SESSION, transcript_path: transcript, cwd: config.space, prompt: "頼む" }, undefined, { signal: new AbortController().signal });
      }
      yield init as unknown as SDKMessage;
      for (const message of messages) {
        if (message === done) writeFileSync(transcript, "{}\n");
        yield message as SDKMessage;
      }
    })()) as unknown as typeof query;
  return runTurn(config, { bot: "cos", policy: currentPolicy(config), launcher, letters: [letter("頼む")], signal: new AbortController().signal, onEvent: () => {} }, { ask });
}

const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as object;
const expected = (path: string) => ({
  session_id: SESSION,
  transcript_path: path,
  rate_limits: { five_hour: { used_percentage: 4, resets_at: five.resetsAt }, seven_day: { used_percentage: 7, resets_at: seven.resetsAt } },
});

describe("cam に渡す使用率の写し", () => {
  test("動かしたアカウントのプロファイルのパスで、1行の JSON を書く", async () => {
    const { config, transcript, snapshots } = fixture();
    await turn(config, { transcript: transcript("alpha"), messages: [limits({ five_hour: five, seven_day: seven }), done] });
    expect(readdirSync(snapshots)).toEqual(["cos-alpha.json"]);
    expect(read(join(snapshots, "cos-alpha.json"))).toEqual(expected(transcript("alpha")));
    expect(readFileSync(join(snapshots, "cos-alpha.json"), "utf8")).not.toContain("\n");
  });

  test("同じセッションを別のアカウントで続けても、前のアカウントの写しを残す", async () => {
    const { config, transcript, snapshots } = fixture();
    await turn(config, { transcript: transcript("alpha"), messages: [limits({ five_hour: five, seven_day: seven }), done] });
    await turn(config, { profile: "beta", transcript: transcript("beta"), messages: [limits({ five_hour: { ...five, utilization: 0.5 }, seven_day: seven }), done] });
    expect(readdirSync(snapshots).sort()).toEqual(["cos-alpha.json", "cos-beta.json"]);
    expect(read(join(snapshots, "cos-alpha.json"))).toEqual(expected(transcript("alpha")));
    expect(read(join(snapshots, "cos-beta.json"))).toMatchObject({ transcript_path: transcript("beta"), rate_limits: { five_hour: { used_percentage: 50 } } });
  });

  test("利用上限で止まった返事の値も書く", async () => {
    const { config, transcript, snapshots } = fixture();
    const result = await turn(config, { transcript: transcript("alpha"), messages: [limits({ five_hour: { ...five, utilization: 1 }, seven_day: seven }, "rejected")] });
    expect(result.status).toBe("usage_limit");
    expect(read(join(snapshots, "cos-alpha.json"))).toMatchObject({ rate_limits: { five_hour: { used_percentage: 100 } } });
  });

  test("会話の記録がまだ無ければ、出来てから書く", async () => {
    const { config, transcript, snapshots } = fixture();
    await turn(config, { transcript: transcript("alpha"), written: false, messages: [limits({ five_hour: five, seven_day: seven }), done] });
    expect(read(join(snapshots, "cos-alpha.json"))).toEqual(expected(transcript("alpha")));
  });

  test("打ち切った後に会話の記録が出来ても、書く", async () => {
    const { config, transcript, snapshots } = fixture();
    const ask = (({ options }: { options: Options }) =>
      (async function* () {
        for (const hook of options.hooks!.UserPromptSubmit![0]!.hooks) await hook({ hook_event_name: "UserPromptSubmit", session_id: SESSION, transcript_path: transcript("alpha"), cwd: config.space, prompt: "頼む" }, undefined, { signal: new AbortController().signal });
        try {
          yield limits({ five_hour: five, seven_day: seven }, "rejected") as unknown as SDKMessage;
        } finally {
          writeFileSync(transcript("alpha"), "{}\n");
        }
      })()) as unknown as typeof query;
    await runTurn(config, { bot: "cos", policy: currentPolicy(config), launcher: join(config.camHome!, "bin", "alpha"), letters: [letter("頼む")], signal: new AbortController().signal, onEvent: () => {} }, { ask });
    expect(read(join(snapshots, "cos-alpha.json"))).toEqual(expected(transcript("alpha")));
  });

  test("置き場を指定したら、そこに書く", async () => {
    const { dir, config, transcript, snapshots } = fixture();
    const elsewhere = join(dir, "elsewhere");
    await turn({ ...config, statuslineDir: elsewhere }, { transcript: transcript("alpha"), messages: [limits({ five_hour: five, seven_day: seven }), done] });
    expect(readdirSync(elsewhere)).toEqual(["cos-alpha.json"]);
    expect(existsSync(snapshots)).toBe(false);
  });

  test.each<[string, object | undefined]>([
    ["5時間枠だけ", { five_hour: five }],
    ["7日枠だけ", { seven_day: seven }],
    ["使用率の無い枠", { five_hour: five, seven_day: { resetsAt: seven.resetsAt } }],
    ["リセット時刻の無い枠", { five_hour: { utilization: 0.1 }, seven_day: seven }],
    ["枠の一覧が無い", undefined],
  ])("%sのときは書かない", async (_, windows) => {
    const { config, transcript, snapshots } = fixture();
    const result = await turn(config, { transcript: transcript("alpha"), messages: [limits(windows), done] });
    expect(result.status).toBe("done");
    expect(existsSync(snapshots)).toBe(false);
  });

  test("cam を使わないときと、cam の起動用コマンドでないときは、何もしない", async () => {
    const { dir, config, transcript, snapshots } = fixture();
    const messages = [limits({ five_hour: five, seven_day: seven }), done];
    for (const [camHome, launcher] of [[undefined, join(dir, "bin", "claude")], [join(dir, "absent"), join(dir, "bin", "claude")], [config.camHome, join(dir, "bin", "claude")]]) {
      const result = await turn({ ...config, camHome }, { transcript: transcript("alpha"), launcher, messages });
      expect(result.status).toBe("done");
    }
    expect(existsSync(snapshots)).toBe(false);
    expect(existsSync(join(dir, "absent"))).toBe(false);
  });

  test("会話の記録がプロファイルの下に無ければ書かない", async () => {
    const { dir, config, snapshots } = fixture();
    await turn(config, { transcript: join(dir, "projects", "space", `${SESSION}.jsonl`), messages: [limits({ five_hour: five, seven_day: seven }), done] });
    expect(existsSync(snapshots)).toBe(false);
  });

  test("書けなくても、返事は最後まで終わる", async () => {
    const { config, transcript, snapshots } = fixture();
    writeFileSync(snapshots, "ディレクトリを作れないようにする");
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await turn(config, { transcript: transcript("alpha"), messages: [limits({ five_hour: five, seven_day: seven }), done] });
      expect(result.status).toBe("done");
      expect(warned).toHaveBeenCalledWith(expect.stringContaining("使用率を書けませんでした"));
    } finally {
      warned.mockRestore();
    }
  });

  test("置き換えに失敗したら、書きかけを残さない", async () => {
    const { config, transcript, snapshots } = fixture();
    mkdirSync(join(snapshots, "cos-alpha.json", "occupied"), { recursive: true });
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await turn(config, { transcript: transcript("alpha"), messages: [limits({ five_hour: five, seven_day: seven }), done] });
      expect(result.status).toBe("done");
      expect(readdirSync(snapshots)).toEqual(["cos-alpha.json"]);
    } finally {
      warned.mockRestore();
    }
  });
});
