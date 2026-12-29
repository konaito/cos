import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// 設定の bots.<名前>.agy がある読むだけの bot に、Antigravity CLI へ文章を渡して返事をもらう形だけを通す。
// 素の agy -p は、確認なしでファイルを書き、コマンドを動かす。下の固定の指定と、決まった物だけを置いた置き場の両方が要る（2026-12-30、agy 1.6.5 で確かめた）。

const DENIED = ["command", "write_file", "read_file", "read_url", "execute_url", "download_url", "mcp"];

// deny は、agy の設定や指定がどうであっても先に効く。strict は、deny の名前が将来変わっても確認なしでは動かさないため。
export const AGY_SETTINGS = JSON.stringify({ toolPermission: "strict", allowNonWorkspaceAccess: false, permissions: { deny: DENIED.map((action) => `${action}(*)`) } });

// deny に名前の無い道具（generate_image）は、子の agent を通して外の画像を読み、外のモデルへ送る。パスや URL を受け取る道具を持たない agent で動かす。tools を空にしても、agy は manage_task だけを足す。
const AGENT = "cos-text-only";
export const AGY_AGENT = `---
name: ${AGENT}
description: Replies in text only.
tools: []
excludeDefaultComponents: true
inheritMcp: false
mainAgent: true
subagent: false
---

Reply to the user in plain text. You have no tools.
`;

// 共有サーバーにつなぐと道具が包みの外で動くので、--no-server を付ける。
const FIXED = `--no-server --disable-slash-commands --agent ${AGENT} --settings '${AGY_SETTINGS}'`;

const OPTIONS = ["--model [A-Za-z0-9][A-Za-z0-9._-]*", "--effort (?:none|low|medium|high|xhigh|max)", "--output-format (?:text|json|stream-json)", "--print-timeout [1-9][0-9]*[smh]"];

// シェルが何も展開しない書き方。単引用符の中と、単引用符の文字だけを入れた二重引用符。
const TEXT = `((?:'[^']*'|"'+")+)`;

// agy は、作業ディレクトリの .agents/ にある hooks.json と mcp_config.json を、deny の指定があっても動かす。指定では切れないので、agent の定義だけを置いた置き場で動かす。
export const agyRoom = (home: string) => join(home, "agy-room");

// TEXT に合った語が、agy に届く文章。
const spoken = (word: string) => Array.from(word.matchAll(/'([^']*)'|"('+)"/g), (part) => part[1] ?? part[2]).join("");
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const quote = (path: string) => `'${path}'`;
const pathPattern = (path: string) => (/^[\w./-]+$/.test(path) ? `(?:'${escaped(path)}'|${escaped(path)})` : escaped(quote(path)));

// agy が親のフォルダの設定や指示を探すのは、repo の一番上まで。置き場を最小の repo にして、そこで終わらせる。空の .git は repo と見なされない（2026-12-30、agy 1.6.5 で確かめた）。
const HEAD = "ref: refs/heads/main\n";

const holds = (dir: string, names: string[]) => readdirSync(dir).sort().join("/") === names.join("/");
const written = (file: string, text: string) => lstatSync(file).isFile() && readFileSync(file, "utf8") === text;

// 足りない物は作る。余分な物、symlink、中身の違う定義があれば、直さずに止める。
function prepared(room: string): boolean {
  const git = join(room, ".git");
  const head = join(git, "HEAD");
  const objects = join(git, "objects");
  const refs = join(git, "refs");
  const custom = join(room, ".agents");
  const agents = join(custom, "agents");
  const definition = join(agents, `${AGENT}.md`);
  try {
    for (const dir of [room, git, objects, refs, custom, agents]) {
      mkdirSync(dir, { recursive: true });
      if (!lstatSync(dir).isDirectory()) return false;
    }
    for (const [file, text] of [[head, HEAD], [definition, AGY_AGENT]] as const) {
      try {
        writeFileSync(file, text, { flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      }
    }
    return (
      holds(room, [".agents", ".git"]) &&
      holds(git, ["HEAD", "objects", "refs"]) &&
      holds(objects, []) &&
      holds(refs, []) &&
      written(head, HEAD) &&
      holds(custom, ["agents"]) &&
      holds(agents, [`${AGENT}.md`]) &&
      written(definition, AGY_AGENT)
    );
  } catch {
    return false;
  }
}

export function agyAllows(command: string, bin: string, home: string): boolean {
  const room = agyRoom(home);
  if (bin.includes("'") || room.includes("'")) return false;
  if (new RegExp(`^${pathPattern(bin)} (?:--help|models)$`).test(command)) return true;
  const run = new RegExp(`^cd ${pathPattern(room)} && ${pathPattern(bin)} ${escaped(FIXED)}(?: (?:${OPTIONS.join("|")}))* -p ${TEXT}$`).exec(command);
  // - で始まる文は、agy がオプションと取り違える。
  return run !== null && !spoken(run[1]!).startsWith("-") && prepared(room);
}

export function agyUsage(bin: string, home: string): string {
  return [
    `agy は次の形だけ通る。使い方の表示は ${quote(bin)} --help、モデルの一覧は ${quote(bin)} models。`,
    `文章を渡すときは cd ${quote(agyRoom(home))} && ${quote(bin)} ${FIXED} -p '<文章>'。`,
    "-p の前には --model、--effort、--output-format、--print-timeout だけを足せる。文章は改行を含んでよく、単引用符の中は展開されない。文章の中の ' は '\"'\"' と書く。文章を - で始めない。",
    "返事は時間がかかるので、Bash の timeout を 600000 にして --print-timeout 9m を付ける。",
  ].join("");
}
