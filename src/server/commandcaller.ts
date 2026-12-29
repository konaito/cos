import { realpathSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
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

// 通すブラウザと、その既定のプロファイルの置き場（~/Library/Application Support の下）。どちらも Chromium の系統。
// Firefox の系統は、大文字の指定や環境変数でも遠隔操作が有効になり、確かめ切れないので通さない。
const BROWSERS: Record<string, string> = {
  "Google Chrome": "Google/Chrome",
  "Google Chrome Beta": "Google/Chrome Beta",
  "Google Chrome Canary": "Google/Chrome Canary",
  "Google Chrome Dev": "Google/Chrome Dev",
  Chromium: "Chromium",
  "Microsoft Edge": "Microsoft Edge",
  "Microsoft Edge Beta": "Microsoft Edge Beta",
  "Microsoft Edge Dev": "Microsoft Edge Dev",
  "Microsoft Edge Canary": "Microsoft Edge Canary",
  "Brave Browser": "BraveSoftware/Brave-Browser",
  "Brave Browser Beta": "BraveSoftware/Brave-Browser-Beta",
  "Brave Browser Nightly": "BraveSoftware/Brave-Browser-Nightly",
  Arc: "Arc/User Data",
  Dia: "Dia/User Data",
  Vivaldi: "Vivaldi",
  Opera: "com.operasoftware.Opera",
};
// 利用者が書ける ~/Applications は入れない。偽のアプリを置くだけで通るため。
const APPLICATION = /^\/Applications\/([^/]+)\.app\/Contents\//;
// WebKit の通信のプロセスは、どのアプリの分も同じ実行ファイルになる。開いているデータの置き場で、Safari か CoS のアプリの分かを見る。
// これを見ないと、数行のスクリプトで出した WKWebView が通る。
const WEBKIT = /^\/System\/.+\/com\.apple\.WebKit\.Networking$/;
const WEBKIT_OWNERS = /^(Containers\/com\.apple\.Safari[^/]*|(WebKit|Caches|HTTPStorages)\/(com\.apple\.Safari(\.WebApp\.[^/]+)?|local\.cos\.mac))(\/|$)/;

// 画面を外から操作できるようになる指定。Chromium は - 1つでも受け付ける。並びと大文字は問わずに断る。
const AUTOMATED =
  /\s-{1,2}(headless|remote-debugging-[a-z-]+|remote-allow-origins|enable-automation|marionette|load-extension|disable-extensions-except|disable-web-security|enable-unsafe-extension-debugging|silent-debugger-extension-api|auto-open-devtools-for-tabs|test-type|utility-cmd-prefix|renderer-cmd-prefix|gpu-launcher|browser-subprocess-path)(?=[=\s]|$)/i;
// プロファイルの置き場の指定。ブラウザが自分の子のプロセスには普段も付けるので、本体にだけ掛ける。
const PROFILE_SWITCH = /\s-{1,2}user-data-dir(?=[=\s]|$)/i;
const HELPER = /^\/Applications\/[^/]+\.app\/Contents\/Frameworks\//;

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

const NOT_OURS = "Safari、Chrome などのブラウザか、CoS のアプリで開いた画面からだけ動かせる";

export function callerCheck(serverPort: number, extra?: string, system: System = macos, self = process.pid, home = userInfo().homedir): CallerCheck {
  // 環境変数の HOME は使わない。差し替えた HOME のブラウザを、普段のプロファイルと読まないため。
  const library = `${home}/Library/`;
  return async (clientPort) => {
    if (process.platform !== "darwin") return "このサーバーの OS では、呼び出し元を確かめられない";
    if (clientPort === undefined) return "呼び出し元を確かめられない";
    const pids = await system.peers(clientPort, serverPort);
    if (pids.length === 0) return "呼び出し元のプロセスが分からない";
    const table = await system.table();
    for (const pid of pids) {
      const chain: Process[] = [];
      for (let at = pid; at > 1 && chain.length < 64; ) {
        if (at === self) return "CoS が動かしているプロセス（bot など）からは動かせない";
        const row = table.get(at);
        if (!row) return "呼び出し元のプロセスが分からない";
        chain.push(row);
        at = row.parent;
      }
      const executable = await system.executable(pid);
      if (executable === undefined) return "呼び出し元のプログラムが分からない";
      if (extra !== undefined && extra.split(":").some((prefix) => prefix !== "" && executable.startsWith(prefix))) continue;
      const webkit = WEBKIT.test(executable);
      const profile = BROWSERS[APPLICATION.exec(executable)?.[1] ?? ""];
      if (!webkit && profile === undefined) return NOT_OURS;
      if (chain.some(({ command }) => AUTOMATED.test(command) || (!HELPER.test(command) && PROFILE_SWITCH.test(command)))) return "自動操作中か、別のプロファイルのブラウザからは動かせない";
      // 指定の書き方に頼らず、開いているファイルでも確かめる。一時のプロファイルは、中の設定だけで遠隔操作を有効にできる。
      const files = (await system.files(pid)).flatMap((file) => (file.startsWith(library) ? [file.slice(library.length)] : []));
      if (webkit ? !files.some((file) => WEBKIT_OWNERS.test(file)) : !files.some((file) => file.startsWith(`Application Support/${profile}/`))) return webkit ? NOT_OURS : "普段のプロファイルで開いたブラウザからだけ動かせる";
    }
    return undefined;
  };
}
