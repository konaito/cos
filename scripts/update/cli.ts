// 更新役の入口。tick は LaunchAgent が1分ごとに打つ。approve は持ち主が端末で打つ。
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { approvalFile, statusFile, updateDir, writeJson } from "../../src/server/updatefiles.ts";
import { CappedLog } from "../service/log.ts";
import { tick, type Launcher } from "./updater.ts";

const USAGE = `使い方: bun run updater <tick|status|approve <コミット>> [--port 4517] [--name cos]
  approve は、表示されたコミットまでの反映を許す。失敗したコミットは、もう一度試す`;
const DEFAULT_DRAIN_MINUTES = 30;

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: { port: { type: "string", default: "4517" }, name: { type: "string", default: "cos" } },
});
const [action, sha] = positionals;
const repo = resolve(import.meta.dir, "../..");
const home = process.env.COS_HOME ?? join(homedir(), ".cos");
const port = Number(values.port);
const { name } = values;

// 設定の読み込みは、依存を使わずにここで行う。読めない設定は、サーバーの側が知らせる。
function serviceSettings(): { label?: string; notify?: string[]; drainAfterMinutes?: number } {
  try {
    const file = process.env.COS_CONFIG || join(home, "config.json");
    return (JSON.parse(readFileSync(file, "utf8")) as { service?: object }).service ?? {};
  } catch {
    return {};
  }
}
const service = serviceSettings();
const logDir = join(homedir(), "Library", "Logs", name);
const label = `${service.label ?? "local"}.${name}.server`;
const domain = `gui/${process.getuid?.()}`;
const plistPath = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);

const launchctl = (...args: string[]) => Bun.spawnSync(["launchctl", ...args], { stdout: "ignore", stderr: "ignore" }).exitCode;

const launchd: Launcher = {
  installed: () => existsSync(plistPath),
  pid: () => {
    try {
      const state = JSON.parse(readFileSync(join(logDir, `${label}.state.json`), "utf8")) as { state: string; pid?: number };
      return state.state === "running" ? state.pid : undefined;
    } catch {
      return undefined;
    }
  },
  // 見張りごと起こし直すので、計画した再起動は失敗に数えられず、見張りのコードも新しくなる。
  restart: async () => {
    launchctl("enable", `${domain}/${label}`);
    if (launchctl("kickstart", "-k", `${domain}/${label}`) === 0) return;
    if (launchctl("bootstrap", domain, plistPath) !== 0) throw new Error(`${label} を起こし直せない`);
  },
};

// PID は再起動をまたいで使い回されるので、始まった時刻と組にして持ち主を見分ける。
const startOf = (pid: number) => Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C" }, stdout: "pipe", stderr: "ignore" }).stdout.toString().trim();

// 手で打った tick と LaunchAgent の tick が重ならないようにする。
function lock(): (() => void) | undefined {
  const path = join(updateDir(home), "lock");
  mkdirSync(updateDir(home), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try {
      const file = openSync(path, "wx");
      writeFileSync(file, `${process.pid} ${startOf(process.pid)}`);
      closeSync(file);
      return () => rmSync(path, { force: true });
    } catch {
      const [pid = "", ...started] = readFileSync(path, "utf8").split(" ");
      if (Number(pid) > 0 && startOf(Number(pid)) === started.join(" ")) return undefined;
      rmSync(path, { force: true });
    }
  }
  return undefined;
}

function approve(sha: string): void {
  // bot の Bash には端末が無い。
  if (!process.stdin.isTTY) {
    console.error("端末で打ってください");
    process.exit(1);
  }
  const found = Bun.spawnSync(["git", "-C", repo, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`], { stdout: "pipe" });
  if (found.exitCode !== 0) {
    console.error(`コミット ${sha} が手元に無い`);
    process.exit(1);
  }
  const full = found.stdout.toString().trim();
  writeJson(approvalFile(home), { sha: full, at: Date.now() });
  console.log(`${full.slice(0, 7)} までの反映を許した。1分ほどで更新役が確かめて反映する`);
}

async function tickOnce(): Promise<void> {
  const unlock = lock();
  if (!unlock) process.exit(0);
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const log = new CappedLog(join(logDir, `${label.replace(/server$/, "update")}.log`), 5 * 1024 * 1024);
  const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  const flags = `${port === 4517 ? "" : ` --port ${port}`}${name === "cos" ? "" : ` --name ${name}`}`;
  const env = process.env.COS_HOME ? `COS_HOME=${quote(process.env.COS_HOME)} ` : "";
  try {
    await tick({
      repo,
      home,
      port,
      launcher: launchd,
      log: (line) => log.line(line),
      notify: async (text) => {
        const command = service.notify?.map((part) => part.replace(/^~(?=\/)/, homedir()));
        if (!command) return log.line("知らせる先が無い（設定の service.notify）");
        const code = await Bun.spawn([...command, text], { stdout: "ignore", stderr: "ignore" }).exited.catch(() => 1);
        if (code !== 0) log.line(`知らせを送れなかった（終了コード ${code}）`);
      },
      command: (commit) => `cd ${quote(repo)} && ${env}bun run updater approve ${commit}${flags}`,
      drainAfterMs: (service.drainAfterMinutes ?? DEFAULT_DRAIN_MINUTES) * 60_000,
    });
  } catch (error) {
    log.line(`失敗した: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exitCode = 1;
  } finally {
    unlock();
  }
}

if (!Number.isInteger(port) || port <= 0 || !/^[a-z0-9-]+$/.test(name)) {
  console.error(USAGE);
  process.exit(2);
}

if (action === "status") {
  console.log(existsSync(statusFile(home)) ? readFileSync(statusFile(home), "utf8").trim() : "記録なし");
} else if (action === "approve" && sha && /^[0-9a-f]{7,40}$/.test(sha)) {
  approve(sha);
} else if (action === "tick") {
  await tickOnce();
} else {
  console.error(USAGE);
  process.exit(2);
}
