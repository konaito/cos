import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { sep } from "node:path";

// コマンドを動かす口は、Host と Origin だけでは守れない。手元の bot は持ち主と同じユーザーで動き、見出しを自由に付けられる。
// そこで、つないできたプロセスそのものを macOS に聞き、持ち主が画面を開くブラウザだけを通す。

export type Process = { parent: number; command: string };
export type System = {
  // この接続の、相手の側のソケットを持つプロセス。
  peers: (clientPort: number, serverPort: number) => Promise<number[]>;
  table: () => Promise<Map<number, Process>>;
  executable: (pid: number) => Promise<string | undefined>;
  files: (pid: number) => Promise<string[]>;
};

export type CallerCheck = (clientPort: number | undefined) => Promise<string | undefined>;

// 利用者が書ける ~/Applications は入れない。偽のアプリを置くだけで通るため。
const BROWSERS = [/^\/Applications\/(Google Chrome( Beta| Canary| Dev)?|Chromium|Microsoft Edge( Beta| Dev| Canary)?|Brave Browser( Beta| Nightly)?|Arc|Dia|Vivaldi|Opera|Firefox( Developer Edition| Nightly)?|Zen( Browser)?)\.app\/Contents\//];
// WebKit の通信のプロセスは、どのアプリの分も同じ実行ファイルになる。開いているデータの置き場で、Safari か CoS のアプリの分かを見る。
// これを見ないと、数行のスクリプトで出した WKWebView が通る。
const WEBKIT = /^\/System\/.+\/com\.apple\.WebKit\.Networking$/;
const WEBKIT_OWNERS = /\/Library\/(Containers\/com\.apple\.Safari[^/]*|(WebKit|Caches|HTTPStorages)\/(com\.apple\.Safari(\.WebApp\.[^/]+)?|local\.cos\.mac))(\/|$)/;
// Chrome は - 1つの指定も受け付ける。大文字も断る。
const AUTOMATED = /\s-{1,2}(headless|remote-debugging-[a-z-]+|enable-automation|marionette)(?=[=\s]|$)/i;

async function output(command: string[]): Promise<string> {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "ignore", env: { LC_ALL: "en_US.UTF-8" } });
  const text = await new Response(child.stdout).text();
  await child.exited;
  return text;
}

export const macos: System = {
  async peers(clientPort, serverPort) {
    const pids = new Set<number>();
    let pid = 0;
    for (const line of (await output(["/usr/sbin/lsof", "-nP", `-iTCP:${clientPort}`, "-sTCP:ESTABLISHED", "-Fpn"])).split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line === `n127.0.0.1:${clientPort}->127.0.0.1:${serverPort}`) pids.add(pid);
    }
    return [...pids];
  },
  async table() {
    const rows = new Map<number, Process>();
    for (const line of (await output(["/bin/ps", "-axww", "-o", "pid=,ppid=,command="])).split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
      if (match) rows.set(Number(match[1]), { parent: Number(match[2]), command: match[3]! });
    }
    return rows;
  },
  async files(pid) {
    return (await output(["/usr/sbin/lsof", "-a", "-p", String(pid), "-Fn"])).split("\n").flatMap((line) => (line.startsWith("n/") ? [line.slice(1)] : []));
  },
  async executable(pid) {
    // ps の名前は書き換えられるので、実際に読み込んでいる実行ファイルを聞く。
    return (await output(["/usr/sbin/lsof", "-a", "-p", String(pid), "-d", "txt", "-Fn"])).split("\n").find((line) => line.startsWith("n"))?.slice(1);
  },
};

// 検証用の一時の置き場で立てたサーバーだけ、環境変数で足したブラウザ（自動操作の物）を通す。本番の置き場では読まない。
export function testClients(home: string, raw = process.env.COS_COMMAND_TEST_CLIENT): string | undefined {
  if (!raw) return undefined;
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  const at = real(home);
  return [tmpdir(), "/tmp"].some((dir) => at.startsWith(real(dir) + sep)) ? raw : undefined;
}

export function callerCheck(serverPort: number, extra?: string, system: System = macos, self = process.pid): CallerCheck {
  return async (clientPort) => {
    if (process.platform !== "darwin") return "このサーバーの OS では、呼び出し元を確認できません";
    if (clientPort === undefined) return "呼び出し元を確認できません";
    const pids = await system.peers(clientPort, serverPort);
    if (pids.length === 0) return "呼び出し元のプロセスが分かりません";
    const table = await system.table();
    for (const pid of pids) {
      const chain: Process[] = [];
      for (let at = pid; at > 1 && chain.length < 64; ) {
        if (at === self) return "CoS が起動しているプロセス（bot など）からは操作できません";
        const row = table.get(at);
        if (!row) return "呼び出し元のプロセスが分かりません";
        chain.push(row);
        at = row.parent;
      }
      const executable = await system.executable(pid);
      if (executable === undefined) return "呼び出し元のプログラムが分かりません";
      if (extra !== undefined && extra.split(":").some((prefix) => prefix !== "" && executable.startsWith(prefix))) continue;
      const webkit = WEBKIT.test(executable) && (await system.files(pid)).some((file) => WEBKIT_OWNERS.test(file));
      if (!webkit && !BROWSERS.some((pattern) => pattern.test(executable))) return "Safari、Chrome などのブラウザか、CoS のアプリで開いた画面からだけ操作できます";
      if (chain.some(({ command }) => AUTOMATED.test(command))) return "自動操作中のブラウザからは操作できません";
    }
    return undefined;
  };
}
