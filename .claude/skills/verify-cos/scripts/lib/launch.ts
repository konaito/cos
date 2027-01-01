import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { copyDefaults } from "../../../../../src/server/agents.ts";
import { seedHome } from "../seed.ts";
import { CLAUDE_DIR, evidenceRoot, FIXTURES, GH_ANSWER, mainCheckout, PROFILE, REPO, requireTempRunDir, RUN_DIR, RUN_DIR_SPEC, saveState, SCRIPTS, type State, STATE_FILE } from "./place.ts";
import { alive, die, freePort, sh, stopProcess } from "./process.ts";
import { startServer, stopServer, waitForServer } from "./server.ts";

export function stamp(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export function build(): void {
  const done = sh(["bun", "run", "build"], { cwd: REPO });
  if (done.code !== 0) die(`bun run build が失敗した\n${done.stdout}\n${done.stderr}`);
}

function putFakeClaude(camHome: string): string {
  const launcher = join(camHome, "bin", PROFILE);
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(launcher, `#!/bin/bash\nexport CLAUDE_CONFIG_DIR=${JSON.stringify(CLAUDE_DIR)}\nexec bun ${JSON.stringify(join(SCRIPTS, "fake-claude.ts"))} "$@"\n`);
  chmodSync(launcher, 0o755);
  return launcher;
}

function putAgents(agentsRoot: string): void {
  const agentsDir = join(agentsRoot, ".claude", "agents");
  mkdirSync(agentsDir, { recursive: true });
  copyDefaults(join(REPO, ".claude", "agents"), agentsDir);
  cpSync(join(SCRIPTS, "..", "seed", "agents"), agentsDir, { recursive: true });
}

function putFakeGh(): void {
  const fakeGh = join(RUN_DIR, "bin", "gh");
  mkdirSync(dirname(fakeGh), { recursive: true });
  writeFileSync(GH_ANSWER, "fail");
  // 呼ばれるのは gh api -i <パス>。一覧には空を返し、PR を1つ聞かれたら中身を返す。中身が fail なら失敗する。
  writeFileSync(fakeGh, `#!/bin/bash\nanswer=$(cat ${JSON.stringify(GH_ANSWER)})\nif [ "$answer" = fail ]; then echo "HTTP 502" >&2; exit 1; fi\nprintf 'HTTP/2.0 200 OK\\n\\r\\n'\ncase "$3" in *\\?*) echo "[]" ;; *) echo "$answer" | sed "s/\\"number\\":0/\\"number\\":\${3##*/}/" ;; esac\n`);
  chmodSync(fakeGh, 0o755);
}

export async function launch(): Promise<State> {
  requireTempRunDir(RUN_DIR_SPEC);
  if (existsSync(STATE_FILE)) {
    const previous = JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
    if (alive(previous.pid)) die(`前の検証のサーバー（pid ${previous.pid}）がまだ動いている。先に cleanup を流す`);
  }
  rmSync(RUN_DIR, { recursive: true, force: true });
  mkdirSync(RUN_DIR, { recursive: true });

  // run から立てるときは、run が先に1回だけビルドしている。
  const laneEvidence = process.env.COS_VERIFY_LANE_EVIDENCE;
  if (laneEvidence === undefined) build();

  const records = process.env.COS_VERIFY_RECORDS ?? join(mainCheckout(), "artifacts", "ui-fixture-home");
  const home = join(RUN_DIR, "home");
  const seeded = seedHome({ home, fixturesDir: FIXTURES, records: existsSync(records) ? records : undefined });

  const camHome = join(RUN_DIR, "cam");
  const launcher = putFakeClaude(camHome);
  const agentsRoot = join(RUN_DIR, "agents-root");
  putAgents(agentsRoot);
  putFakeGh();

  const port = await freePort();
  const pid = startServer({ home, agentsRoot, camHome, port });

  const state: State = {
    pid,
    port,
    url: `http://127.0.0.1:${port}`,
    runDir: RUN_DIR,
    home,
    camHome,
    launcher,
    agentsRoot,
    session: `cos-verify-${createHash("sha1").update(RUN_DIR).digest("hex").slice(0, 8)}-${stamp()}`,
    evidenceDir: laneEvidence ?? join(evidenceRoot(), stamp()),
    startedAt: new Date().toISOString(),
    copiedRecords: seeded.copied,
  };
  saveState(state);
  mkdirSync(state.evidenceDir, { recursive: true });

  await waitForServer(state);

  console.log(`launch: ${state.url}（pid ${state.pid}）`);
  console.log(`  記録 ${home}（seed ${seeded.seeded.length}本、写した本物の記録 ${seeded.copied}本）`);
  console.log(`  起動コマンド ${launcher}`);
  console.log(`  証拠 ${state.evidenceDir}`);
  return state;
}

export async function cleanup(): Promise<void> {
  requireTempRunDir(RUN_DIR_SPEC);
  if (!existsSync(STATE_FILE)) {
    console.log("cleanup: 片付けるものが無い");
    return;
  }
  const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
  sh(["agent-browser", "--session", state.session, "close"], { timeoutMs: 20_000 });
  await stopServer(state);
  for (const file of ["server.log", "fake-claude.log"]) {
    if (existsSync(join(state.runDir, file)) && existsSync(state.evidenceDir)) cpSync(join(state.runDir, file), join(state.evidenceDir, file));
  }
  rmSync(RUN_DIR, { recursive: true, force: true });
  const kept = existsSync(state.evidenceDir) ? readdirSync(state.evidenceDir).filter((file) => statSync(join(state.evidenceDir, file)).size > 0) : [];
  console.log(`cleanup: サーバー（pid ${state.pid}）と ${RUN_DIR} を片付けた`);
  console.log(`  証拠は残っている: ${state.evidenceDir}（${kept.length}ファイル）`);
  if (kept.length === 0) die("証拠が残っていない");
}
