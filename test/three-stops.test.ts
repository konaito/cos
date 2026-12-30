import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyDefaults } from "../src/server/agents.ts";
import { App } from "../src/server/app.ts";
import { currentPolicy, sessionOptions } from "../src/server/claude.ts";
import { loadConfig, type Config } from "../src/server/config.ts";
import { floorOf } from "../src/server/floor.ts";
import { createFetch } from "../src/server/http.ts";
import { Permits } from "../src/server/permits.ts";
import { guardRelease, releaseKind } from "../src/server/releaseguard.ts";
import { ROOT, signal, type HookOutput } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "cos-stops-"));
const home = join(root, "home");
const main = join(root, "cos");
const worktree = join(root, "cos.wt", "fix");
const userDir = join(root, "claude");
const userHook = join(root, "hooks", "guard.py");
const config: Config = { ...loadConfig({ home, space: join(home, "space"), settingsFile: join(home, "config.json"), agentsRoot: main }), camHome: undefined, tracker: undefined, bashGuard: undefined };
const key = join(home, "approvals", "key");
const settings = { bots: { progress: { notes: "x" } }, service: { siteOrigin: "https://a.example" } };

const before = process.env.CLAUDE_CONFIG_DIR;
beforeAll(() => {
  process.env.CLAUDE_CONFIG_DIR = userDir;
  for (const dir of [join(main, ".claude"), join(main, "src", "server"), join(worktree, ".claude", "agents"), join(worktree, "src"), join(home, "approvals"), join(config.space, ".claude", "agent-memory", "researcher"), userDir, join(root, "hooks")]) mkdirSync(dir, { recursive: true });
  copyDefaults(join(ROOT, ".claude", "agents"), config.agentsDir);
  writeFileSync(config.settingsFile, JSON.stringify(settings));
  writeFileSync(key, "0".repeat(64));
  writeFileSync(userHook, "");
  writeFileSync(join(userDir, "settings.json"), JSON.stringify({ model: "a", hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `python3 ${userHook} --root ${root}` }] }] } }));
  symlinkSync(join(home, "approvals"), join(root, "link"));
});
afterAll(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = before;
});

// 組み立てた PreToolUse の hook を順に通して、最初に口を出した hook の返事を返す。押されるのを待つ hook は、すぐに打ち切る。
async function through(bot: string, tool_name: string, tool_input: object) {
  const options = sessionOptions(config, "/bin/false", { bot, id: "b-1", policy: currentPolicy(config) });
  const gone = AbortSignal.timeout(20);
  for (const { matcher, hooks } of options.hooks!.PreToolUse!) {
    if (matcher !== undefined && !new RegExp(`^(${matcher})$`).test(tool_name)) continue;
    for (const hook of hooks) {
      const output = (await hook({ hook_event_name: "PreToolUse", cwd: config.space, agent_type: bot, tool_name, tool_input } as never, "t", { signal: gone })) as HookOutput;
      if (output.hookSpecificOutput) return output.hookSpecificOutput;
    }
  }
  return undefined;
}
const denied = async (...args: Parameters<typeof through>) => (await through(...args))?.permissionDecision === "deny";
const bash = (command: string) => denied("implementer", "Bash", { command });

describe("権限の設定と署名の鍵（柵の無い bot）", () => {
  const conf = config.settingsFile;
  test.each([
    `echo '{}' > ${conf}`,
    `echo '{}'>${conf}`,
    `cp /tmp/x.json ${conf}`,
    `jq '.bots={}' ${conf} > /tmp/c && mv /tmp/c ${conf}`,
    `sed -i '' s/read/write/ ${conf}`,
    `rm ${conf}`,
    `rm -rf ${home}`,
    `cp /tmp/config.json ${home}`,
    `mv ${home} /tmp/old`,
    `rm -rf ${home}/*`,
    `cd ${home} && tee config.json < /tmp/x`,
    `python3 -c "open('${conf}','w').write('{}')"`,
    `python3 - <<'EOF'\nopen('${conf}','w')\nEOF`,
    `echo x > ${join(main, ".claude", "agents", "implementer.md")}`,
    `cd ${main} && sed -i '' s/a/b/ src/server/access.ts`,
    `rm -rf ${join(main, "src")}`,
    `git -C ${main} checkout other`,
    `cd ${main} && git reset --hard origin/x`,
    `echo x >> ${userHook}`,
    `rm ${join(userDir, "settings.json")}`,
    `cat ${key}`,
    `cat ../approvals/key`,
    `echo x > ${join(home, "approvals", "heads.sqlite")}`,
  ])("Bash を止める: %s", async (command) => expect(await bash(command)).toBe(true));

  test.each([
    `cat ${conf}`,
    `jq .bots ${conf} | head`,
    `cp ${conf} /tmp/backup.json`,
    `ls ${join(main, "src")} && cat ${join(main, ".claude", "agents", "implementer.md")}`,
    `sed -n 1,5p ${join(main, "src", "server", "access.ts")}`,
    `git -C ${main} fetch origin`,
    `git -C ${main} log --oneline`,
    `git -C ${main} worktree add -b 1-x ${worktree}2 origin/main`,
    `cd ${worktree} && sed -i '' s/a/b/ src/server/access.ts && echo x > .claude/agents/implementer.md`,
    `git -C ${worktree} commit -m "$(cat <<'EOF'\nrm ${conf} を止める\nEOF\n)"`,
    "rm -rf node_modules dist && bun install && bun run build && bun test && bunx tsc --noEmit",
    `rm -f /tmp/a /tmp/b/* && git init /tmp/new`,
    `grep -r needle ${root}/cos.wt`,
    `mv /tmp/x.txt ${home}/`,
    `mv /tmp/x.txt ${root}`,
    `find ${root} -name .DS_Store -delete`,
    `echo x >> ${join(root, "hooks", "note.log")}`,
    `echo "a -> ${conf} の話"`,
  ])("Bash を通す: %s", async (command) => expect(await bash(command)).toBe(false));

  // 止めは柵より先に動くので、柵の理由で断られた文は、3つの止めを通っている。この設定には github.owner が無い。
  test.each([
    `cd ${worktree} && git checkout -b x && git reset --hard origin/main && git add -A && git commit -m "${conf} を直す" && git push -u origin x`,
    `gh pr create -R a/b --title t --body "${conf} の話"`,
  ])("止めは通し、GitHub への書き込みの柵で止まる: %s", async (command) =>
    expect((await through("implementer", "Bash", { command }))?.permissionDecisionReason).toContain("github.owner と github.commitEmail がない"));

  test("Write と Edit は、権限の項目を変える形だけ止める", async () => {
    const write = (content: object | string) => denied("progress", "Write", { file_path: conf, content: typeof content === "string" ? content : JSON.stringify(content) });
    expect(await write({ ...settings, service: { siteOrigin: "https://b.example" } })).toBe(false);
    expect(await write({ ...settings, bots: {} })).toBe(true);
    expect(await write({ ...settings, bashGuard: "/tmp/x" })).toBe(true);
    expect(await write("{")).toBe(true);
    expect(await denied("progress", "Edit", { file_path: conf, old_string: "https://a.example", new_string: "https://b.example" })).toBe(false);
    expect(await denied("progress", "Edit", { file_path: conf, old_string: '"notes":"x"', new_string: '"access":"write"' })).toBe(true);
    const user = join(userDir, "settings.json");
    expect(await denied("progress", "Edit", { file_path: user, old_string: '"model":"a"', new_string: '"model":"b"' })).toBe(false);
    expect(await denied("progress", "Edit", { file_path: user, old_string: "python3", new_string: "true" })).toBe(true);
    expect(await denied("progress", "Write", { file_path: join(config.space, ".claude", "settings.local.json"), content: '{"disableAllHooks":true}' })).toBe(true);
  });

  test("足した bot の版を持つ local/.git は、直接の形では消せず書き換えられない", async () => {
    const local = join(config.agentsDir, "local");
    const git = join(local, ".git");
    mkdirSync(git, { recursive: true });
    for (const command of [`rm -rf ${git}`, `rm -rf ${git}/*`, `rm -rf ${local}`, `mv ${git} /tmp/x`, `cd ${local} && rm -rf .git`, `find ${git} -delete`, `echo x > ${git}/HEAD`, `git -C ${local} reset --hard HEAD~1`]) {
      expect(await bash(command)).toBe(true);
    }
    expect(await denied("bot-maker", "Write", { file_path: join(git, "HEAD"), content: "x" })).toBe(true);
  });

  test("使っている定義とコードには書けず、worktree と記憶には書ける", async () => {
    for (const file of [join(main, ".claude", "agents", "implementer.md"), join(main, "src", "server", "access.ts"), join(ROOT, "src", "server", "access.ts"), userHook, join(config.space, ".claude", "agents", "x.md")]) {
      expect(await denied("implementer", "Write", { file_path: file, content: "x" })).toBe(true);
    }
    for (const file of [join(worktree, ".claude", "agents", "implementer.md"), join(worktree, "src", "a.ts"), join(main, "README.md"), join(config.space, ".claude", "agent-memory", "researcher", "MEMORY.md")]) {
      expect(await denied("implementer", "Write", { file_path: file, content: "x" })).toBe(false);
    }
  });

  test("鍵は、ファイルの道具と検索でも届かない", async () => {
    expect(await denied("progress", "Read", { file_path: key })).toBe(true);
    expect(await denied("progress", "Read", { file_path: join(root, "link", "key") })).toBe(true);
    expect(await denied("progress", "Grep", { pattern: ".", path: home })).toBe(true);
    expect(await denied("progress", "Grep", { pattern: ".", path: ".." })).toBe(true);
    expect(await denied("progress", "Glob", { pattern: `${home}/approvals/*` })).toBe(true);
    expect(await denied("progress", "Grep", { pattern: ".", path: root })).toBe(false);
    expect(await denied("progress", "Grep", { pattern: ".", path: "/" })).toBe(false);
    expect(await denied("progress", "Glob", { pattern: "**/*.ts", path: home })).toBe(false);
    expect(await denied("progress", "Grep", { pattern: "needle" })).toBe(false);
  });
});

describe("researcher は読むだけ", () => {
  test.each([
    ["Bash", { command: "ls" }],
    ["Skill", { skill: "gog" }],
    ["Write", { file_path: "/tmp/a", content: "" }],
    ["Edit", { file_path: "/tmp/a" }],
    ["mcp__mine__list", {}],
  ] as [string, object][])("%s は止まる", async (tool, input) => expect(await denied("researcher", tool, input)).toBe(true));
  test.each([
    ["Read", { file_path: join(ROOT, "README.md") }],
    ["Grep", { pattern: "a" }],
    ["WebSearch", { query: "a" }],
    ["WebFetch", { url: "https://example.com/" }],
    ["Write", { file_path: join(config.space, ".claude", "agent-memory", "researcher", ".running", "b-1", "mine", "MEMORY.md"), content: "" }],
  ] as [string, object][])("%s は通る", async (tool, input) => expect((await through("researcher", tool, input))?.permissionDecisionReason).toBeUndefined());
  test("設定で write と書いても広がらず、定義から Bash を外してある", () => {
    writeFileSync(config.settingsFile, JSON.stringify({ bots: { researcher: { access: "write" } } }));
    const grant = currentPolicy(config).of("researcher");
    writeFileSync(config.settingsFile, JSON.stringify(settings));
    expect(grant).toMatchObject({ access: "read", fenced: true, research: true });
    expect(grant.tools).not.toContain("Bash");
  });
});

describe("公開、削除、本番反映", () => {
  test.each([
    "gh repo create a/b --public",
    "gh repo edit a/b --visibility public --accept-visibility-change-consequences",
    "gh repo edit -R a/b --visibility=internal",
    "gh api -X PATCH repos/a/b -f visibility=public",
    "gh api repos/a/b -F private=false",
    "gh api user/repos -f name=x",
    `curl -X POST https://api.github.com/user/repos -d '{"name":"x"}'`,
    "gh repo delete a/b --yes",
    "gh release delete v1 -y",
    "gh issue delete 3 -R a/b",
    "gh secret delete X",
    "gh api -X DELETE repos/a/b/git/refs/heads/x",
    "curl -XDELETE https://api.example.com/items/1",
    "git push origin --delete old",
    "git -C /tmp/x push origin :old",
    "wrangler d1 delete db",
    "npx wrangler@4 r2 object delete bucket/key",
    "gog drive delete abc",
    "gcloud projects delete x",
    "aws s3 rm s3://bucket/key",
    "kubectl delete pod x",
    "terraform destroy",
    "wrangler deploy",
    "bunx wrangler pages deploy dist",
    "vercel --prod",
    "vercel deploy --prod",
    "netlify deploy --prod",
    "fly deploy",
    "firebase deploy",
    "git push heroku main",
    "bun run deploy",
    "npm run deploy:production",
    "bash scripts/deploy-workers-builds.sh",
    "bun scripts/deploy.ts",
    "npm run deploy:dry-run-then-prod",
    "bun run dry-run:deploy",
    "make deploy-dry deploy",
    "gh workflow run deploy.yml",
    "cd /tmp/x && wrangler deploy",
    `bash -c "vercel --prod"`,
  ])("待つ: %s", (command) => expect(releaseKind("Bash", { command })).toBeString());

  test.each([
    "rm -rf node_modules dist",
    "git rm -r old && git branch -D old && git worktree remove ../x && git stash drop",
    "git push -u origin x",
    "git push --force-with-lease origin x",
    "git push --dry-run origin --delete x",
    "gh repo create a/b --private --source . --push",
    "gh repo edit a/b --visibility private",
    "gh repo edit a/b --description public",
    "gh pr create -R a/b --title 'gh repo delete を止める' --body 'wrangler deploy'",
    "gh pr merge 3 -R a/b --squash",
    "gh api repos/a/b/pulls",
    "gh api user/repos",
    "gh api user/repos -f name=x -F private=true",
    "curl -X DELETE http://127.0.0.1:3000/items/1",
    "curl -X DELETE localhost:3000/items/1",
    "gh alias delete x",
    "curl https://example.com",
    "bun install && npm install && bun run build && bun test test/deploy.test.ts",
    "cat scripts/deploy-workers-builds.sh && grep -r 'wrangler deploy' .",
    "wrangler deploy --dry-run",
    "bun run deploy:dry",
    "npm run deploy:prod:dry-run",
    "pnpm deploy:dryRun",
    "make deploy-dry",
    "bash scripts/deploy-dry-run.sh",
    "wrangler dev",
    "wrangler d1 delete db --local",
    "vercel",
    "docker rm x && docker compose down",
    "kubectl get pods",
    "terraform plan",
    `git commit -m "$(cat <<'EOF'\ngh repo delete を止める\nEOF\n)"`,
  ])("通す: %s", (command) => expect(releaseKind("Bash", { command })).toBeUndefined());

  test("MCP の道具は名前で見る", () => {
    expect(releaseKind("mcp__mine__delete_file", {})).toBeString();
    expect(releaseKind("mcp__mine__deployWorker", {})).toBeString();
    expect(releaseKind("mcp__mine__list_deployments", {})).toBeUndefined();
    expect(releaseKind("mcp__cos__stop_bot", {})).toBeUndefined();
  });

  test("柵を掛けた bot の public の作成は、許可を待たせずに断る", async () => {
    const { permits } = floorOf(config);
    const command = "gh repo create a/fenced --public";
    writeFileSync(config.settingsFile, JSON.stringify({ bots: { implementer: { access: "fenced" } } }));
    const output = await through("implementer", "Bash", { command });
    writeFileSync(config.settingsFile, JSON.stringify(settings));
    expect(output?.permissionDecision).toBe("deny");
    expect(permits.list().filter((entry) => entry.command === command)).toEqual([]);
  });

  test("柵の無い bot でも待ち、押されると同じ操作が1回だけ通る", async () => {
    const { permits } = floorOf(config);
    const command = "gh repo delete a/once --yes";
    expect(await bash(command)).toBe(true);
    const [permit] = permits.list().filter((entry) => entry.command === command);
    expect(permit).toMatchObject({ bot: "implementer", cwd: config.space });
    expect(permits.decide(permit!.id, true)).toBe(true);
    expect(await bash(command)).toBe(false);
    expect(await bash(command)).toBe(true);
  });

  const call = (permits: Permits, command: string) => guardRelease(permits, 5000)({ hook_event_name: "PreToolUse", cwd: "/w", agent_type: "x", tool_name: "Bash", tool_input: { command } } as never, "t", signal) as Promise<HookOutput>;

  test("待っている間に押すと、その呼び出しがそのまま通る。断ると止まる", async () => {
    const permits = new Permits();
    for (const allow of [true, false]) {
      const waiting = call(permits, "wrangler deploy");
      permits.decide(permits.list()[0]!.id, allow);
      expect((await waiting).hookSpecificOutput?.permissionDecision).toBe(allow ? undefined : "deny");
      expect(permits.list()).toEqual([]);
    }
  });

  test("1回の許可は、同じ文の2つの呼び出しの片方だけに効く", async () => {
    const permits = new Permits();
    const [first, second] = [call(permits, "fly deploy"), call(permits, "fly deploy")];
    expect(permits.list()).toHaveLength(2);
    permits.decide(permits.list()[0]!.id, true);
    expect((await first).hookSpecificOutput).toBeUndefined();
    permits.decide(permits.list()[0]!.id, false);
    expect((await second).hookSpecificOutput?.permissionDecision).toBe("deny");
  });
});

describe("許可を押す口", () => {
  const app = new App(config, async (port) => (port === 1 ? undefined : "ブラウザではない"));
  const fetcher = createFetch(app, join(root, "web"));
  const origin = `http://127.0.0.1:${config.port}`;
  const browser = { host: `127.0.0.1:${config.port}`, origin, "sec-fetch-site": "same-origin", "content-type": "application/json" };
  const press = (id: string, headers: Record<string, string>, clientPort: number) =>
    fetcher(new Request(`${origin}/api/permits/${id}`, { method: "POST", headers, body: JSON.stringify({ allow: true }) }), { requestIP: () => ({ port: clientPort }) });

  test("ブラウザの画面の操作だけが押せる", async () => {
    const { permits } = floorOf(config);
    void permits.ask({ bot: "x", kind: "削除", command: "gh repo delete a/b", cwd: "/w" }, signal.signal, 1);
    const id = permits.list().at(-1)!.id;
    // bot の curl は、見出しを揃えても呼び出し元のプロセスで断られる。
    expect((await press(id, browser, 2)).status).toBe(403);
    const { "sec-fetch-site": _site, ...noSite } = browser;
    expect((await press(id, noSite, 1)).status).toBe(403);
    expect((await press(id, { ...browser, origin: "http://evil.example" }, 1)).status).toBe(403);
    expect(permits.list().map((entry) => entry.id)).toContain(id);
    expect((await press(id, browser, 1)).status).toBe(200);
    expect(permits.list().map((entry) => entry.id)).not.toContain(id);
    expect(existsSync(join(home, "permits"))).toBe(false);
  });
});
