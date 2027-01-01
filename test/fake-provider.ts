// cam のほかのプロバイダーの偽物。1行1件の JSON を受け、道具を使う前に聞く。実物の codex と agy は呼ばない。
export {};

type Input = { prompt?: string; steer?: string; ruling?: { allow: boolean; reason?: string; calls?: { input: { command?: string } }[] } };

const out = (message: object): void => void process.stdout.write(`${JSON.stringify(message)}\n`);
const THREAD = process.argv[2] || crypto.randomUUID();
const steered: string[] = [];
let answer: ((ruling: NonNullable<Input["ruling"]>) => void) | undefined;

out({ thread: THREAD });

async function turn(text: string): Promise<void> {
  if (text.startsWith("run ") || text.startsWith("steered ")) {
    const command = text.slice(text.indexOf(" ") + 1);
    const ruled = new Promise<NonNullable<Input["ruling"]>>((resolve) => (answer = resolve));
    out({ ask: { name: "shell", input: { cmd: command } } });
    const ruling = await ruled;
    if (text.startsWith("steered ")) while (steered.length === 0) await Bun.sleep(10);
    out({ text: ruling.allow ? `ran ${ruling.calls![0]!.input.command}` : `denied ${ruling.reason}` });
  } else if (text === "hang") {
    out({ delta: "途中" });
    await new Promise(() => {});
  } else if (text === "logout") return out({ end: { status: "error", trouble: { kind: "logged_out", message: "codex login をしてください" } } });
  else if (text === "limit") return out({ end: { status: "error", trouble: { kind: "usage_limit", message: "上限です", resetsAt: Math.floor(Date.now() / 1000) + 3600 } } });
  else out({ text: `${THREAD}: ${[text, ...steered].join(" + ")}` });
  out({ end: { status: "done" } });
}

let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  const lines = buffer.split("\n");
  buffer = lines.pop()!;
  for (const line of lines) {
    const input = JSON.parse(line) as Input;
    if (input.prompt !== undefined) void turn(input.prompt);
    if (input.steer !== undefined) steered.push(input.steer);
    if (input.ruling) answer?.(input.ruling);
  }
}
process.exit(0);
