// 新しい版の型検査、試験、ビルドを、書ける場所を絞って動かす。
// bot が自分でマージできる試験と画面のコードも、ここで持ち主の権限で動く。絞らないと、設定、合格の控え、依存の中身を書き換えられる。
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const SANDBOX = "/usr/bin/sandbox-exec";
// 隔離の中では、もう一度隔離できない。中で流す試験は、この印を見る。
export const CONFINED = "COS_UPDATE_CONFINED";

export type Place = {
  // 新しい版を取り出した所。書けるのは、ビルドの出力と、ビルドが使う一時の置き場だけ。
  stage: string;
  // 空の HOME と一時ディレクトリ。
  scratch: string;
  // 読ませない所。合格の控えの鍵と、会話の記録がある。
  home: string;
};
export type Confine = (cmd: string[], place: Place) => string[];

const quoted = (path: string) => JSON.stringify(path);
const escaped = (path: string) => path.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

// home から、読ませる置き場までの途中のフォルダ。src/server/paths.ts は、名前を確かめるために上から順に一覧を読む。
function between(home: string, path: string): string[] {
  const parent = dirname(path);
  return parent === home ? [home] : parent.startsWith(`${home}/`) ? [...between(home, parent), parent] : [];
}

function profile({ stage, scratch, home }: Place): string {
  const listed = [...new Set([stage, scratch].flatMap((path) => between(home, path)))].map((path) => ` (literal ${quoted(path)})`).join("");
  return `(version 1)
(allow default)
(deny file-write*)
(allow file-write*
  (subpath ${quoted(scratch)}) (subpath ${quoted(join(stage, "dist"))})
  (regex #"^${escaped(stage)}/node_modules/\\.vite(-temp)?(/|$)")
  (subpath "/private/tmp") (subpath "/private/var/tmp")
  (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/"))
(deny file-read-data (subpath ${quoted(home)}))
(allow file-read-data (subpath ${quoted(stage)}) (subpath ${quoted(scratch)})${listed})
(deny process-exec (literal "/bin/launchctl") (literal "/usr/bin/open") (literal "/usr/bin/osascript") (literal "/usr/bin/at") (literal "/usr/bin/crontab"))
(deny appleevent-send)
(allow process-exec (literal "/bin/ps") (with no-sandbox))`;
}

// 隔離できなければ動かさない。
export const confine: Confine = (cmd, place) => {
  if (!existsSync(SANDBOX)) throw new Error(`${SANDBOX} が無いので、新しい版を確かめられない`);
  const [stage, scratch, home] = [place.stage, place.scratch, place.home].map((path) => realpathSync(path)) as [string, string, string];
  return [SANDBOX, "-p", profile({ stage, scratch, home }), ...cmd];
};

// /usr/bin の git などは、本体を探す控えを隔離の外に書こうとする。本体の置き場を先に見せる。
export function toolsPath(path: string | undefined): string | undefined {
  const found = Bun.spawnSync(["/usr/bin/xcode-select", "-p"], { stdout: "pipe", stderr: "ignore" });
  const dir = found.exitCode === 0 ? join(found.stdout.toString().trim(), "usr", "bin") : "";
  return existsSync(join(dir, "git")) ? `${dir}:${path ?? ""}` : path;
}
