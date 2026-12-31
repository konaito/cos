// 全部の試験を、worktree をまたいで同時に1本だけ流すための順番。
// 順番はカーネルの flock で持つ。持ち手が SIGKILL で落ちても外れるので、pid や時刻で持ち主の生死を推測しない。
import { dlopen, read, CString, type Pointer } from "bun:ffi";
import { closeSync, fstatSync, ftruncateSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { join, relative } from "node:path";

// TMPDIR は隔離や起動の仕方で変わるので、場所を固定する。
const FILE = () => process.env.COS_TEST_TURN_FILE ?? `/tmp/cos-test-turn-${process.getuid!()}.lock`;
const [LOCK_EX, LOCK_NB] = [2, 4];
const POLL_MS = 1_000;
const REMIND_MS = 60_000;

const libc = () =>
  dlopen("/usr/lib/libSystem.B.dylib", {
    flock: { args: ["i32", "i32"], returns: "i32" },
    _NSGetArgc: { args: [], returns: "ptr" },
    _NSGetArgv: { args: [], returns: "ptr" },
  }).symbols;

// preload の process.argv には、bun test に渡した引数が出ない。
export function commandLine(): string[] {
  const { _NSGetArgc, _NSGetArgv } = libc();
  const argv = read.ptr(_NSGetArgv()!) as Pointer;
  return Array.from({ length: read.i32(_NSGetArgc()!) }, (_, i) => String(new CString(read.ptr(argv, i * 8) as Pointer)));
}

// 値を次の引数で受け取る指定。値を、流すファイルの指定と数えない。
const TAKES_VALUE = new Set(["-t", "--test-name-pattern", "--timeout", "--rerun-each", "--retry", "--seed", "--max-concurrency", "--reporter", "--reporter-outfile", "--coverage-reporter", "--coverage-dir", "--preload", "-r", "--shard", "--path-ignore-patterns"]);
const TEST_FILES = "**/*{.test,_test_,.spec,_spec_,_test,_spec}.{ts,tsx,js,jsx}";

// ファイルの指定が無いか、指定がすべての試験ファイルに当たれば、全部の試験と数える。-t で名前を絞っただけでも全部。
export function isWholeRun(args: string[], repo: string): boolean {
  // 見張って流し直すものは終わらないので、順番を持たせない。--test-worker は --parallel の下の働き手。
  if (args.some((arg) => arg === "--watch" || arg === "--hot" || arg === "--test-worker")) return false;
  const filters = args.filter((arg, i) => !arg.startsWith("-") && !TAKES_VALUE.has(args[i - 1] ?? ""));
  if (filters.length === 0) return true;
  const files = [...new Bun.Glob(TEST_FILES).scanSync({ cwd: join(repo, "test") })].map((file) => join(repo, "test", file));
  return files.every((file) => filters.some((filter) => (filter.startsWith("/") ? file : relative(repo, file)).includes(filter.replace(/^\.\//, ""))));
}

type Holder = { pid: number; cwd: string };
export type Turn = { fd: number; hold: (pid: number) => void };

function holder(path: string): Holder | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Holder;
  } catch {
    return undefined;
  }
}

// 順番が来るまで戻らない。順番は、fd を持つプロセスがすべて終わると外れる。
export function takeTurn(say: (line: string) => void = (line) => console.error(line)): Turn | undefined {
  const path = FILE();
  const { flock } = libc();
  const started = Date.now();
  let said: number | undefined;
  for (;;) {
    const fd = openSync(path, "a+", 0o600);
    if (flock(fd, LOCK_EX | LOCK_NB) === 0) {
      // 待つ間に置き場が消されて作り直されると、別の実体を2本が持てる。
      if (fstatSync(fd).ino !== statSync(path, { throwIfNoEntry: false })?.ino) {
        closeSync(fd);
        continue;
      }
      const hold = (pid: number) => {
        ftruncateSync(fd);
        writeSync(fd, JSON.stringify({ pid, cwd: process.cwd() } satisfies Holder));
      };
      hold(process.pid);
      if (said !== undefined) say("順番が来たので、全部の試験を始めます。");
      return { fd, hold };
    }
    closeSync(fd);
    const other = holder(path);
    // bun test --isolate は、ファイルごとに preload を流し直す。順番を持っているのは自分。
    if (other?.pid === process.pid) return undefined;
    const who = other ? `（pid ${other.pid}、${other.cwd}）` : "";
    if (said === undefined) say(`ほかの全部の試験が流れているので、順番を待っています${who}。`);
    else if (Date.now() - said >= REMIND_MS) say(`まだ順番を待っています。待ち始めて${Math.round((Date.now() - started) / 60_000)}分です${who}。`);
    else {
      Bun.sleepSync(POLL_MS);
      continue;
    }
    said = Date.now();
    Bun.sleepSync(POLL_MS);
  }
}

// 順番を取れない事情があっても、試験は落とさずに流す。
export function takeTurnFor(args: () => string[], repo: string): Turn | undefined {
  try {
    return isWholeRun(args(), repo) ? takeTurn() : undefined;
  } catch (error) {
    console.error(`試験の順番を取れないので、待たずに流します: ${String(error)}`);
    return undefined;
  }
}
