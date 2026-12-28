import { App } from "../src/server/app.ts";
import type { StreamEvent } from "../src/shared/protocol.ts";

const args = process.argv.slice(2);
let conversationId: string | undefined;
if (args[0] === "--conversation") {
  conversationId = args[1];
  args.splice(0, 2);
}
if (args.length === 0) {
  console.error("使い方: bun run scripts/talk.ts [--conversation <id>] <本文>...（本文を複数渡すと同じ会話で順に送る）");
  process.exit(2);
}

const app = new App();
const conversation = conversationId ? app.conversations.get(conversationId) : app.conversations.create();
if (!conversation) {
  console.error(`会話 ${conversationId} が無い`);
  process.exit(2);
}
console.log(`conversation ${conversation.id}`);
console.log(`agents ${app.config.agentsDir}`);
console.log(`space ${app.config.space}`);

const clock = () => new Date().toTimeString().slice(0, 8);
const short = (value: unknown, max: number) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…（全${text.length}字）` : text;
};
const jobBots = new Map<string, string>();
const who = (jobId?: string) => (jobId ? `  [${jobBots.get(jobId) ?? jobId.slice(-6)}]` : "[cos]");

function print(event: StreamEvent): void {
  switch (event.kind) {
    case "text_delta":
      return;
    case "user":
      return console.log(`${clock()} USER ${short(event.text, 600)}`);
    case "text":
      return console.log(`${clock()} ${who(event.jobId)} TEXT ${short(event.text, event.jobId ? 800 : 4000)}`);
    case "tool_call":
      return console.log(`${clock()} ${who(event.jobId)} CALL ${event.name} ${short(event.input, 400)}`);
    case "tool_result":
      return console.log(`${clock()} ${who(event.jobId)} RESULT${event.isError ? "(error)" : ""} ${short(event.output, 400)}`);
    case "job_started":
      jobBots.set(event.jobId, event.botId);
      return console.log(`${clock()} [cos] JOB_STARTED → ${event.botId}「${event.description}」 ${short(event.prompt, 500)}`);
    case "job_finished":
      return console.log(`${clock()} [cos] JOB_FINISHED ← ${event.botId} ${event.status} ${event.durationMs}ms ${short(event.reply, 400)}`);
    default:
      return console.log(`${clock()} ${event.kind.toUpperCase()} ${short(event, 500)}`);
  }
}

app.conversations.log(conversation.id).subscribe(print);

let exitCode = 0;
for (const text of args) {
  const sent = app.conversations.send(conversation.id, text);
  if (!sent.accepted) {
    console.error(`送れなかった: ${sent.reason}`);
    exitCode = 1;
    break;
  }
  await app.conversations.settled(conversation.id);
  const status = app.conversations.get(conversation.id)?.lastStatus;
  if (status !== "done") {
    exitCode = 1;
    break;
  }
}
console.log(`conversation ${conversation.id} exit ${exitCode}`);
process.exit(exitCode);
