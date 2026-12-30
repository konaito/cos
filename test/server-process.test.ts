import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentPolicy, runTurn } from "../src/server/claude.ts";
import { loadConfig } from "../src/server/config.ts";
import { letter } from "../src/server/mail.ts";
import { ClaudeProcesses, surviveFaults, type Host } from "../src/server/processes.ts";
import { ROOT } from "./support.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cos-process-"));
});
afterEach(() => {
  const notes = join(home, "claude-processes");
  if (existsSync(notes)) chmodSync(notes, 0o700);
  rmSync(home, { recursive: true, force: true });
});

const sleeper = () => ({ command: "sleep", args: ["30"], cwd: home, env: process.env as Record<string, string>, signal: new AbortController().signal });
const exited = (child: ReturnType<ClaudeProcesses["spawn"]>) => new Promise<void>((resolve) => child.once("exit", () => resolve()));

test("控えを書けないときは、claude を残さずに始めるのをやめる", () => {
  const notes = join(home, "claude-processes");
  mkdirSync(notes);
  chmodSync(notes, 0o500);
  const processes = new ClaudeProcesses(home);
  expect(() => processes.spawn(sleeper(), () => {})).toThrow("保存データを書けない");
  expect(readdirSync(notes)).toEqual([]);
});

test("終わった claude の控えを消せなくても、サーバーは落ちない", async () => {
  const processes = new ClaudeProcesses(home);
  const child = processes.spawn(sleeper(), () => {});
  const notes = join(home, "claude-processes");
  const [note] = readdirSync(notes);
  expect(JSON.parse(readFileSync(join(notes, note!), "utf8"))).toMatchObject({ owner: process.pid });
  chmodSync(notes, 0o500);
  const done = exited(child);
  processes.stopAll();
  await done;
  expect(readdirSync(notes)).toEqual([note!]);
});

test("終わる合図とターミナルを閉じた合図で、立てた claude を止めて終わる", () => {
  const listeners = new Map<string, () => void>();
  const codes: number[] = [];
  let stopped = 0;
  surviveFaults({ stopAll: () => stopped++ } as unknown as ClaudeProcesses, { on: (event, listener) => listeners.set(event, listener as () => void), exit: (code) => codes.push(code) } as Host);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) listeners.get(signal)!();
  expect([stopped, codes]).toEqual([3, [0, 0, 0]]);
});

test("拾われない例外と失敗があっても、プロセスは動き続ける", () => {
  const script = join(home, "survive.ts");
  writeFileSync(
    script,
    `import { surviveFaults } from ${JSON.stringify(join(ROOT, "src/server/processes.ts"))};
surviveFaults({ stopAll() {} } as never);
setTimeout(() => { throw new Error("例外"); }, 1);
void Promise.reject(new Error("失敗"));
setTimeout(() => console.log("alive"), 30);
`,
  );
  const result = Bun.spawnSync([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
  expect([result.exitCode, result.stdout.toString().trim()]).toEqual([0, "alive"]);
  expect(result.stderr.toString()).toContain("例外");
  expect(result.stderr.toString()).toContain("失敗");
});

// claude を起動できないときに、返事が理由つきのエラーで終わり、控えが残らないこと。Claude Code は呼ばない。
test.each([
  ["実行ファイルが無い", () => join(home, "missing-claude")],
  ["起動してすぐ落ちる", () => "/usr/bin/false"],
])("claude の%sとき、返事はエラーで終わり、控えを残さない", async (_name, launcher) => {
  const config = { ...loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: ROOT }), bashGuard: undefined };
  mkdirSync(config.space, { recursive: true });
  const asked = letter("一");
  const result = await runTurn(config, { bot: "cos", policy: currentPolicy(config), letters: [asked], launcher: launcher(), signal: new AbortController().signal, onEvent: () => {} });
  expect(result.status).toBe("error");
  expect(result.detail).not.toBe("");
  expect(result.unread).toEqual([asked]);
  const notes = join(home, "claude-processes");
  await Bun.sleep(50);
  expect(existsSync(notes) ? readdirSync(notes) : []).toEqual([]);
});
