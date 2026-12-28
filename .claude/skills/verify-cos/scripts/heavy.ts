import type { LogEvent, PersistedBody } from "../../../../src/shared/protocol.ts";

export const HEAVY_END = "ここが会話の終わり";
export const OUTPUT_END = "ここが出力の終わり";
export const INPUT_END = "ここが入力の終わり";
export const OWN_TOOL = "toolu_heavy_own";

const TOOLS = 300;
const AT = Date.parse("2026-12-26T12:00:00.000Z");
const line = (seed: number) => `${String(seed).padStart(4, "0")} src/example/file-${seed % 37}.ts: 作り物の出力の行。長い記録を模す ${(seed * 7919) % 100003}\n`;
const lines = (seed: number, count: number) => Array.from({ length: count }, (_, index) => line(seed + index)).join("");

const essay = (count: number): PersistedBody[] => Array.from({ length: count }, (_, index) => ({ kind: "text", text: `${index + 1}段落目。画面を縦に長くするための作り物の文。` }));

// 道具の出力が大半を占める、約1.2MBの作り物の会話。paragraphs を渡すと、最初と最後に文を足して画面より長くする。
export function heavyConversation(id: string, title: string, paragraphs = 0): { id: string; title: string; lastStatus: "done"; events: LogEvent[] } {
  const bodies: PersistedBody[] = [
    { kind: "user", text: title },
    { kind: "run_started", profile: "seed", model: "claude-haiku-5-5", agents: ["cos", "char-counter"] },
    ...essay(paragraphs),
    { kind: "tool_call", id: OWN_TOOL, name: "Bash", input: { command: `cat <<'EOF'\n${lines(1, 12)}${INPUT_END}\nEOF` } },
    { kind: "tool_result", id: OWN_TOOL, output: `${lines(1, 60)}${OUTPUT_END}`, isError: false },
    { kind: "job_started", jobId: `job-${id}`, botId: "char-counter", description: "長い記録を残す", prompt: "たくさん調べて" },
    ...Array.from({ length: TOOLS }, (_, index): PersistedBody[] => [
      { kind: "tool_call", id: `toolu_heavy_${index}`, name: "Bash", input: { command: `sed -n '${index},$p' <<'EOF'\n${lines(index, 6)}EOF` }, jobId: `job-${id}` },
      { kind: "tool_result", id: `toolu_heavy_${index}`, output: lines(index, 38), isError: false, jobId: `job-${id}` },
    ]).flat(),
    { kind: "job_finished", jobId: `job-${id}`, botId: "char-counter", status: "done", reply: "調べ終わった。" },
    ...essay(paragraphs),
    { kind: "text", text: `まとめた。${HEAVY_END}` },
    { kind: "run_finished", status: "done", durationMs: 60_000, turns: 3 },
  ];
  return { id, title, lastStatus: "done", events: bodies.map((body, index) => ({ ...body, seq: index + 1, at: new Date(AT + index * 100).toISOString() }) as LogEvent) };
}
