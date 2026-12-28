import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { cosHome, readSettings } from "../../src/server/settings.ts";
import { plist, TUNNEL_EDGE_HOST, tunnelConfig, tunnelOf } from "./files.ts";

const USAGE = `使い方: bun run service <install|uninstall|status> <server|tunnel|update|all> [--port 4517] [--name cos] [--env COS_X=値]
  update は、main の新しいコミットを自動で反映する更新役。server と同じ --port と --name で入れる
  --name は試験用。cos のほかの名前にすると、別のラベルと別のトンネル設定で入る`;

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    port: { type: "string", default: "4517" },
    name: { type: "string", default: "cos" },
    env: { type: "string", multiple: true, default: [] },
  },
});
const [action, target] = positionals;
const kinds: Kind[] = target === "all" ? ["server", "tunnel", "update"] : target === "server" || target === "tunnel" || target === "update" ? [target] : [];
const port = Number(values.port);
if (!["install", "uninstall", "status"].includes(action ?? "") || kinds.length === 0 || !Number.isInteger(port) || port <= 0 || !/^[a-z0-9-]+$/.test(values.name)) {
  console.error(USAGE);
  process.exit(2);
}

type Kind = "server" | "tunnel" | "update";
const UPDATE_INTERVAL_SECONDS = 60;
const repoRoot = resolve(import.meta.dir, "../..");
const home = homedir();
const { service, cam } = readSettings();
const logDir = join(home, "Library", "Logs", values.name);
const domain = `gui/${process.getuid?.()}`;
const labelOf = (kind: Kind) => `${service.label ?? "local"}.${values.name}.${kind}`;
const plistOf = (kind: Kind) => join(home, "Library", "LaunchAgents", `${labelOf(kind)}.plist`);
const tunnelConfigPath = join(home, ".cloudflared", `${values.name}.yml`);

function run(command: string[]): { code: number; out: string } {
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode ?? 1, out: result.stdout.toString() + result.stderr.toString() };
}

function need(command: string): string {
  const path = Bun.which(command);
  if (!path) throw new Error(`${command} が無い`);
  return path;
}

function extraEnv(): Record<string, string> {
  return Object.fromEntries(
    values.env.map((entry) => {
      const at = entry.indexOf("=");
      if (at <= 0 || !entry.startsWith("COS_")) throw new Error(`--env は COS_X=値 で書く: ${entry}`);
      return [entry.slice(0, at), entry.slice(at + 1)];
    }),
  );
}

const servicePath = [".bun/bin", ".local/bin", ".claude/local"]
  .map((dir) => join(home, dir))
  .concat(cam ? join(cam, "bin") : [])
  .concat("/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin")
  .join(":");

function commandOf(kind: Kind): { supervisor: string[]; command: string[]; env: Record<string, string> } {
  if (kind === "server") {
    return {
      supervisor: [],
      command: [need("bun"), "run", "src/server/index.ts"],
      env: {
        COS_PORT: String(port),
        ...(service.apiHost ? { COS_PUBLIC_HOSTS: service.apiHost } : {}),
        ...(service.siteOrigin ? { COS_ALLOWED_ORIGINS: service.siteOrigin } : {}),
        ...extraEnv(),
      },
    };
  }
  if (kind === "update") return { supervisor: [], command: [need("bun"), "run", join(repoRoot, "scripts", "update", "cli.ts"), "tick", "--port", String(port), "--name", values.name], env: extraEnv() };
  return {
    supervisor: ["--wait-dns", TUNNEL_EDGE_HOST],
    command: [need("cloudflared"), "tunnel", "--config", tunnelConfigPath, "--no-autoupdate", "run"],
    env: {},
  };
}

async function bootout(label: string): Promise<void> {
  run(["launchctl", "bootout", `${domain}/${label}`]);
  for (let i = 0; i < 100; i++) {
    if (run(["launchctl", "print", `${domain}/${label}`]).code !== 0) return;
    await Bun.sleep(250);
  }
  throw new Error(`${label} が止まらない`);
}

async function install(kind: Kind): Promise<void> {
  const label = labelOf(kind);
  if (values.name === "cos" && /\.wt\//.test(repoRoot)) throw new Error("worktree からは入れない。本体の checkout から入れる（試験なら --name を付ける）");
  if (kind === "server" && !existsSync(join(repoRoot, "dist", "web", "index.html"))) throw new Error("画面がまだビルドされていない（bun run build）");

  const { supervisor, command, env } = commandOf(kind);
  await bootout(label);
  if (kind === "server") {
    const listener = run(["lsof", "-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"]).out.trim();
    if (listener) throw new Error(`ポート ${port} は pid ${listener} が使っている。止めてから入れ直す`);
  } else if (kind === "tunnel") {
    const tunnel = tunnelOf(service);
    const credentials = join(home, ".cloudflared", `${tunnel.tunnelId}.json`);
    if (!existsSync(credentials)) throw new Error(`トンネルの認証ファイルが無い: ${credentials}`);
    writeFileSync(tunnelConfigPath, tunnelConfig(port, credentials, tunnel), { mode: 0o600 });
    const check = run([need("cloudflared"), "tunnel", "--config", tunnelConfigPath, "ingress", "validate"]);
    if (check.code !== 0) throw new Error(`トンネルの設定が通らない: ${check.out}`);
  }

  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  // 更新役は常駐させず、間隔を置いて起こす。
  const args = kind === "update" ? command : [need("bun"), "run", join(repoRoot, "scripts", "service", "supervise.ts"), "--label", label, "--dir", logDir, ...supervisor, "--", ...command];
  writeFileSync(
    plistOf(kind),
    plist({ label, args, cwd: repoRoot, env: { PATH: servicePath, LANG: "ja_JP.UTF-8", ...env }, bootLog: join(logDir, `${label}.boot.log`), intervalSeconds: kind === "update" ? UPDATE_INTERVAL_SECONDS : undefined }),
  );
  const steps = [
    ["plutil", "-lint", plistOf(kind)],
    ["launchctl", "enable", `${domain}/${label}`],
    ["launchctl", "bootstrap", domain, plistOf(kind)],
  ];
  for (const step of steps) {
    const { code, out } = run(step);
    if (code !== 0) throw new Error(`${step.join(" ")} が失敗した: ${out}`);
  }
  console.log(`入れた: ${label}（127.0.0.1:${port}、ログ ${join(logDir, `${label}.log`)}）`);
}

async function uninstall(kind: Kind): Promise<void> {
  const label = labelOf(kind);
  await bootout(label);
  rmSync(plistOf(kind), { force: true });
  if (kind === "tunnel") rmSync(tunnelConfigPath, { force: true });
  console.log(`外した: ${label}（ログは ${logDir} に残る）`);
}

function status(kind: Kind): boolean {
  const label = labelOf(kind);
  const loaded = run(["launchctl", "print", `${domain}/${label}`]).code === 0;
  const disabled = new RegExp(`"${label.replaceAll(".", "\\.")}" => (disabled|true)`).test(run(["launchctl", "print-disabled", domain]).out);
  const statePath = kind === "update" ? join(cosHome(), "update", "status.json") : join(logDir, `${label}.state.json`);
  const state = existsSync(statePath) ? readFileSync(statePath, "utf8").trim() : "記録なし";
  console.log(`${label}: ${!existsSync(plistOf(kind)) ? "入っていない" : loaded ? "読み込み済み" : "読み込まれていない"}${disabled ? "（無効。install で戻る）" : ""}`);
  console.log(state);
  return loaded && (kind === "update" || state.includes('"running"'));
}

let ok = true;
for (const kind of kinds) {
  try {
    if (action === "install") await install(kind);
    else if (action === "uninstall") await uninstall(kind);
    else ok = status(kind) && ok;
  } catch (error) {
    console.error(`${labelOf(kind)}: ${error instanceof Error ? error.message : String(error)}`);
    ok = false;
  }
}
process.exit(ok ? 0 : 1);
