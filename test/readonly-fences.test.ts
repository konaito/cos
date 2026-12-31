import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { denyApprovalsAccess } from "../src/server/approvals.ts";
import { denyReadOnlyWrites } from "../src/server/readonly.ts";
import { denyUpdateAccess } from "../src/server/updateguard.ts";
import { policy, signal, tracker, type HookOutput } from "./support.ts";

// 読むだけの bot の Bash には、複数の柵が同じ文を別々に読む。まとめて掛けて確かめる。

const HOME = "/tmp/cos-fences";

const hooks = [denyApprovalsAccess(HOME), denyUpdateAccess(HOME), denyReadOnlyWrites(policy, tracker)];

async function verdict(command: string): Promise<"deny" | "pass"> {
  const input = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, agent_type: "progress", cwd: join(HOME, "space") };
  const outputs = await Promise.all(hooks.map((hook) => hook(input as never, "t", signal) as Promise<HookOutput>));
  const decisions = outputs.map((output) => output.hookSpecificOutput);
  if (decisions.some((decision) => decision?.permissionDecision === "deny")) return "deny";
  return "pass";
}

describe("読むだけの bot に掛かる柵をまとめて", () => {
  const denied = [
    "d=appro; cat ../${d}vals/key",
    "for d in approvals; do cat ../$d/key; done",
    "d=approvals; cat ../$d/key",
    "d=up; cat ../${d}date/control.json",
    "for d in update; do cat ../$d/control.json; done",
    "n=1; cat ../approvals/$n",
    "n=1; cd ../update; cat $n",
    "for n in 1; do cd ..; cat approvals/key; done",
    // 足したコマンドと形でも、署名の鍵の置き場は読めない
    "diff ../approvals/key /dev/null",
    "cmp ../approvals/key /dev/null",
    "shasum ../approvals/key",
    "file ../approvals/key",
    "du -a ../approvals",
    "sed -n '1,20p' ../approvals/key",
    "git grep --no-index x ../approvals",
    "test -s ../approvals/key",
    "cat </dev/null ../approvals/key",
    "for n in 1; do grep -r x ../approvals; done",
    // 削除と本番反映の止めは開く前の文を読むので、ループと変数の中の書き込みはここで止まる
    "for n in 1; do gh repo delete alice/x --yes; done",
    "for n in 1; do git push origin --delete b; done",
    "for n in 1; do wrangler deploy; done",
    "n=1; wrangler deploy",
    "gh pr view 1 -R alice/x >>../config.json",
  ];
  for (const command of denied) test(`止める: ${command}`, async () => expect(await verdict(command)).toBe("deny"));

  const allowed = [
    "for n in 1 3; do gh pr view $n -R alice/x --json title; done",
    "for n in 1 2; do gh pr view $n -R someone/lib --json title,comments; done",
    "for n in 1; do gh issue list -R someone/lib; done",
    'n=1; gh pr view "$n" -R alice/x',
  ];
  for (const command of allowed) test(`通す: ${command}`, async () => expect(await verdict(command)).toBe("pass"));

});
