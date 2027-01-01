import { closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeReports } from "./report.ts";
import { build, stamp } from "./launch.ts";
import { evidenceRoot, requireTempRunDir, RUN_DIR, RUN_DIR_SPEC, SCRIPTS } from "./place.ts";
import { alive, commandOf, die, sh, sleep, stopProcess } from "./process.ts";
import { checkFeatures, longestFirst } from "./drive.ts";

const ENTRY = join(SCRIPTS, "cos-verify.ts");
// 台本を切り離して流す間の置き場。launch が作り直す RUN_DIR とは分ける。
const JOB_DIR = `${RUN_DIR}-run`;
const JOB_FILE = join(JOB_DIR, "job.json");
const LOG_FILE = join(JOB_DIR, "run.log");
const RESULT_FILE = join(JOB_DIR, "result.json");

const LANES = Number(process.env.COS_VERIFY_LANES ?? "4");
// 同じ Mac で流れている全部の worktree を合わせた、同時に動く機能の数。
const SLOTS = 6;
const SLOT_DIR = "/tmp/cos-verify/slots";
// Bash の1回の上限は10分。
const WAIT_MS = 9 * 60_000;
export const STILL_RUNNING = 3;

type Job = { pid: number; features: string[]; evidenceDir: string };

const readJob = (): Job | undefined => (existsSync(JOB_FILE) ? (JSON.parse(readFileSync(JOB_FILE, "utf8")) as Job) : undefined);
const working = (pid: number, command: string) => alive(pid) && commandOf(pid).includes(command);
const laneDir = (feature: string) => join(JOB_DIR, feature);
const lanePid = (feature: string) => join(JOB_DIR, `${feature}.pid`);

// Bash が切られると、その子孫のプロセスも止められる。間の1つが先に終わると、work は親の無いプロセスになって残る。
export function start(names: string[]): void {
  const features = checkFeatures(names);
  requireTempRunDir(RUN_DIR_SPEC);
  requireTempRunDir(JOB_DIR);
  const previous = readJob();
  if (previous && working(previous.pid, "cos-verify.ts work")) die(`前の run（${previous.features.join(" ")}）がまだ流れている。wait で終わりを待つか、cleanup で止める`);
  if (existsSync(JOB_DIR) && readdirSync(JOB_DIR).some((name) => existsSync(join(JOB_DIR, name, "state.json")))) die("前の run の片付けが残っている。先に cleanup を流す");
  rmSync(JOB_DIR, { recursive: true, force: true });
  mkdirSync(JOB_DIR, { recursive: true });
  const detached = sh(["bun", ENTRY, "detach", ...features]);
  if (detached.code !== 0) die(`切り離して流せなかった: ${detached.stderr}`);
  console.log(`run: ${features.join(" ")} を流し始めた。途中の出力 ${LOG_FILE}`);
}

export function detach(features: string[]): void {
  const log = openSync(LOG_FILE, "a");
  const child = Bun.spawn(["bun", ENTRY, "work", ...features], { stdin: "ignore", stdout: log, stderr: log, detached: true });
  const job: Job = { pid: child.pid, features, evidenceDir: join(evidenceRoot(), stamp()) };
  writeFileSync(JOB_FILE, JSON.stringify(job));
  child.unref();
  closeSync(log);
}

export async function wait(): Promise<number> {
  const job = readJob();
  if (!job) die("流している run が無い。run <機能…> から始める");
  const deadline = Date.now() + WAIT_MS;
  while (!existsSync(RESULT_FILE) && working(job.pid, "cos-verify.ts work") && Date.now() < deadline) await sleep(500);
  const lines = readFileSync(LOG_FILE, "utf8").split("\n").filter((line) => line !== "" && !/^(PASS|ok) /.test(line));
  const digest = lines.filter((line) => /^(TIME|FAIL|RETRY|SKIP|run:) ?/.test(line)).join("\n");
  if (existsSync(RESULT_FILE)) {
    const { ok } = JSON.parse(readFileSync(RESULT_FILE, "utf8")) as { ok: boolean };
    console.log(ok ? digest : lines.join("\n"));
    return ok ? 0 : 1;
  }
  if (!working(job.pid, "cos-verify.ts work")) {
    console.log(lines.join("\n"));
    die("run が結果を残さずに終わった。cleanup を流してから、もう一度流す");
  }
  const done = lines.filter((line) => /^TIME (?!ビルド)/.test(line)).length;
  console.log(`${digest}\nwait: まだ流れている（${done}/${job.features.length} の機能が終わった）。流し直さずに、もう一度 wait を打つ`);
  return STILL_RUNNING;
}

async function takeSlot(): Promise<() => void> {
  for (;;) {
    for (let nth = 0; nth < SLOTS; nth++) {
      const slot = join(SLOT_DIR, String(nth));
      mkdirSync(SLOT_DIR, { recursive: true });
      try {
        writeFileSync(slot, String(process.pid), { flag: "wx" });
        return () => rmSync(slot, { force: true });
      } catch {
        if (abandoned(slot)) rmSync(slot, { force: true });
      }
    }
    await sleep(500);
  }
}

function abandoned(slot: string): boolean {
  try {
    const owner = readFileSync(slot, "utf8");
    return owner === "" ? Date.now() - statSync(slot).mtimeMs > 10_000 : !working(Number(owner), "cos-verify.ts work");
  } catch {
    return false;
  }
}

async function runLane(feature: string, evidenceDir: string): Promise<boolean> {
  const freeSlot = await takeSlot();
  try {
    const log = join(JOB_DIR, `${feature}.log`);
    const file = Bun.file(log);
    const lane = Bun.spawn(["bun", ENTRY, "lane", feature], {
      env: { ...process.env, COS_VERIFY_RUN: laneDir(feature), COS_VERIFY_LANE_EVIDENCE: join(evidenceDir, feature) },
      stdin: "ignore",
      stdout: file,
      stderr: file,
    });
    writeFileSync(lanePid(feature), String(lane.pid));
    const code = await lane.exited;
    process.stdout.write(readFileSync(log, "utf8"));
    if (code !== 0) console.log(`FAIL ${feature} / 終了コード ${code}`);
    return code === 0;
  } finally {
    freeSlot();
  }
}

export async function work(features: string[]): Promise<void> {
  Bun.spawn(["caffeinate", "-i", "-w", String(process.pid)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
  const began = performance.now();
  while (readJob()?.pid !== process.pid) await sleep(20);
  const { evidenceDir } = readJob()!;
  build();
  console.log(`TIME ビルド / ${Math.round((performance.now() - began) / 100) / 10}秒`);

  const queue = longestFirst(features);
  let ok = true;
  const lane = async () => {
    for (let feature = queue.shift(); feature !== undefined; feature = queue.shift()) ok = (await runLane(feature, evidenceDir)) && ok;
  };
  await Promise.all(Array.from({ length: Math.min(LANES, queue.length) }, lane));

  const total = mergeReports(evidenceDir, features);
  ok &&= total.failed === 0 && total.missing.length === 0;
  console.log(`run: ${total.checks - total.failed}/${total.checks} が通った${total.missing.length > 0 ? `。報告の無い機能 ${total.missing.join(" ")}` : ""}。${Math.round((performance.now() - began) / 1000)}秒。証拠 ${evidenceDir}`);
  cpSync(LOG_FILE, join(evidenceDir, "run.log"));
  writeFileSync(RESULT_FILE, JSON.stringify({ ok }));
}

// 途中で止めた run の、流す役、機能ごとの台本、サーバーの順に片付ける。
export async function cleanupRun(): Promise<void> {
  requireTempRunDir(RUN_DIR_SPEC);
  requireTempRunDir(JOB_DIR);
  const job = readJob();
  if (!job) return;
  await stopProcess(job.pid, "cos-verify.ts work");
  for (const feature of job.features) {
    if (existsSync(lanePid(feature)) && working(Number(readFileSync(lanePid(feature), "utf8")), "cos-verify.ts lane")) await stopProcess(Number(readFileSync(lanePid(feature), "utf8")), "cos-verify.ts lane");
    if (!existsSync(join(laneDir(feature), "state.json"))) continue;
    const cleaned = sh(["bun", ENTRY, "cleanup"], { env: { ...process.env, COS_VERIFY_RUN: laneDir(feature) } });
    console.log(cleaned.stdout);
    if (cleaned.code !== 0) die(`${feature} の片付けが失敗した: ${cleaned.stderr}`);
  }
  rmSync(JOB_DIR, { recursive: true, force: true });
  console.log(`cleanup: run（${job.features.join(" ")}）を片付けた`);
}
