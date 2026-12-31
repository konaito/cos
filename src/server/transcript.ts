import { getSessionInfo, importSessionToStore, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AGENT_PATH = /^subagents\/(?:.*\/)?agent-([\w-]+)$/;

export type Entry = SessionStoreEntry;
type SubagentTranscript = { agentId: string; toolUseId: string; entries: Entry[] };
export type Transcript = { sessionId: string; entries: Entry[]; subagents: SubagentTranscript[] };

// stamp は記録が変わったかを安く見るための値。whole は、最後の行まで書き終わっているか。
export type Found =
  | { state: "present"; path: string; stamp: string; whole: boolean }
  | { state: "missing" }
  | { state: "unreadable"; reason: string };
export type Loaded = { state: "present"; transcript: Transcript; stamp: string; whole: boolean } | Exclude<Found, { state: "present" }>;

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

export function resumeCommand(space: string, sessionId: string): string {
  if (!isSessionId(sessionId)) throw new Error("sessionId の形式が違います");
  return `cd '${space.replaceAll("'", `'\\''`)}' && claude --resume ${sessionId}`;
}

// サーバーが立てる claude と同じ置き場を見る。cam を通すときは、どのアカウントの projects も ~/.claude/projects を指す前提。
export function projectsDir(): string {
  return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
}

const codeOf = (error: unknown) => (error as { code?: string }).code ?? String(error);
const isAbsent = (error: unknown) => ["ENOENT", "ENOTDIR"].includes(codeOf(error));

function endsWithNewline(path: string, size: number): boolean {
  const file = openSync(path, "r");
  try {
    const last = Buffer.alloc(1);
    readSync(file, last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    closeSync(file);
  }
}

function inspect(path: string): Found {
  try {
    const { size, mtimeMs } = statSync(path);
    if (size === 0) return { state: "unreadable", reason: "記録のファイルが空です" };
    return { state: "present", path, stamp: `${size}:${mtimeMs}`, whole: endsWithNewline(path, size) };
  } catch (error) {
    return isAbsent(error) ? { state: "missing" } : { state: "unreadable", reason: `記録を開けません（${codeOf(error)}）` };
  }
}

const folders = new Map<string, string>();

// 置き場の名前の付け方は Claude Code の内側の決まりなので、作らずに探す。
export function findSession(sessionId: string): Found {
  if (!isSessionId(sessionId)) return { state: "unreadable", reason: "sessionId の形式が違います" };
  const root = projectsDir();
  const known = folders.get(`${root}/${sessionId}`);
  if (known) {
    const found = inspect(join(root, known, `${sessionId}.jsonl`));
    if (found.state !== "missing") return found;
  }
  // 会話の記録は、ほとんどが同じいくつかのディレクトリにある。数千ある一覧を読む前に、そこを見る。
  for (const name of new Set(folders.values())) {
    const found = inspect(join(root, name, `${sessionId}.jsonl`));
    if (found.state !== "present") continue;
    folders.set(`${root}/${sessionId}`, name);
    return found;
  }
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (error) {
    return isAbsent(error) ? { state: "missing" } : { state: "unreadable", reason: `記録の保存先を開けません（${codeOf(error)}）` };
  }
  let blocked: Found | undefined;
  for (const name of names) {
    const found = inspect(join(root, name, `${sessionId}.jsonl`));
    if (found.state === "present") {
      folders.set(`${root}/${sessionId}`, name);
      return found;
    }
    if (found.state === "unreadable") blocked ??= found;
  }
  return blocked ?? { state: "missing" };
}

// この作業場所から resume できる記録があるか。ファイルの頭と終わりだけを読む。
export async function checkSession(sessionId: string, space: string): Promise<Found> {
  const found = findSession(sessionId);
  if (found.state !== "present" || (await getSessionInfo(sessionId, { dir: space }).catch(() => undefined))) return found;
  // 見出しを作れない記録でも undefined が返るので、読んで確かめる。
  const loaded = await readSession(sessionId, space);
  return loaded.state === "present" ? found : loaded;
}

// 記録の行を読む所はここだけ。importSessionToStore は alpha で、行の形も SDK の約束の外にある。
// 形が変わると test/transcript.test.ts が落ちる。getSessionMessages は、圧縮より前の分を返さないので使わない。
export async function readSession(sessionId: string, space: string): Promise<Loaded> {
  const found = findSession(sessionId);
  if (found.state !== "present") return found;
  const entries: Entry[] = [];
  const agents = new Map<string, { toolUseId?: string; entries: Entry[] }>();
  try {
    await importSessionToStore(
      sessionId,
      {
        append: async ({ subpath }, batch) => {
          if (subpath === undefined) {
            entries.push(...batch);
            return;
          }
          const agentId = AGENT_PATH.exec(subpath)?.[1];
          if (agentId === undefined) return;
          const agent = agents.get(agentId) ?? { entries: [] };
          agents.set(agentId, agent);
          for (const entry of batch) {
            if (entry.type === "agent_metadata") agent.toolUseId = typeof entry.toolUseId === "string" ? entry.toolUseId : undefined;
            else agent.entries.push(entry);
          }
        },
        load: async () => null,
      },
      { dir: space },
    );
  } catch (error) {
    // ほかの作業場所にある記録は、ここから resume できない。
    if (/\bnot found\b/.test(String(error))) return { state: "missing" };
    return { state: "unreadable", reason: `記録を読み込めません（${codeOf(error)}）` };
  }
  const subagents = [...agents].flatMap(([agentId, { toolUseId, entries }]) => (toolUseId === undefined ? [] : [{ agentId, toolUseId, entries }]));
  return { state: "present", transcript: { sessionId, entries, subagents }, stamp: found.stamp, whole: found.whole };
}
