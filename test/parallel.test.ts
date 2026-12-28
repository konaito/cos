import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { World } from "../src/server/authority.ts";
import { Claims, type ClaimResult } from "../src/server/claims.ts";
import { sessionOptions } from "../src/server/claude.ts";
import { loadConfig } from "../src/server/config.ts";
import { guardTracker } from "../src/server/trackerguard.ts";
import { defaults, github, policyOf, tracker } from "./support.ts";

const root = mkdtempSync(join(tmpdir(), "cos-parallel-test-"));
const home = join(root, "home");
const projects = join(root, "projects");
mkdirSync(home, { recursive: true });
mkdirSync(projects);
const settingsFile = join(home, "config.json");
writeFileSync(settingsFile, JSON.stringify({ projectsDir: projects }));
const config = loadConfig({ home, space: join(home, "space"), settingsFile });
const hooks = sessionOptions(config, "/bin/false").hooks!;

type Output = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string } };

async function fire(event: "PreToolUse" | "SubagentStart" | "SubagentStop", input: Record<string, unknown>): Promise<Output[]> {
  const matchers = (hooks[event] ?? []).filter(({ matcher }) => matcher === undefined || new RegExp(`^(${matcher})$`).test(String(input.tool_name)));
  const signal = new AbortController().signal;
  return Promise.all(matchers.flatMap((matcher) => matcher.hooks.map((hook) => hook({ hook_event_name: event, cwd: config.space, ...input } as never, String(input.tool_use_id), { signal }) as Promise<Output>)));
}

const start = async (bot: string, id: string) => (await fire("SubagentStart", { agent_type: bot, agent_id: id })).map((output) => output.hookSpecificOutput?.additionalContext ?? "").join("\n");
const stop = (bot: string, id: string) => fire("SubagentStop", { agent_type: bot, agent_id: id, last_assistant_message: "" });
const denial = (outputs: Output[]) => outputs.find((output) => output.hookSpecificOutput?.permissionDecision === "deny")?.hookSpecificOutput?.permissionDecisionReason;

test("同じ名前の5体が同時に記憶を書いても、5体分の追記が残る", async () => {
  const shared = join(config.space, ".claude", "agent-memory", "researcher");
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, "MEMORY.md"), "# 記憶\n\n- 前からある行\n");
  const ids = ["r1", "r2", "r3", "r4", "r5"];
  const files = await Promise.all(ids.map(async (id) => join(/記憶の写し: (\S+?)\/?$/m.exec(await start("researcher", id))?.[1] ?? shared, "MEMORY.md")));
  const seen = files.map((file) => readFileSync(file, "utf8"));
  for (const [i, id] of ids.entries()) {
    expect(denial(await fire("PreToolUse", { agent_type: "researcher", agent_id: id, tool_name: "Write", tool_input: { file_path: files[i] } }))).toBeUndefined();
    writeFileSync(files[i]!, `${seen[i]}- ${id} の追記\n`);
  }
  await Promise.all(ids.map((id) => stop("researcher", id)));
  const lines = readFileSync(join(shared, "MEMORY.md"), "utf8").trim().split("\n");
  expect(lines.filter((line) => line.endsWith("の追記")).sort()).toEqual(ids.map((id) => `- ${id} の追記`));
  expect(lines).toContain("- 前からある行");
});

const taken: ClaimResult = { code: 0, text: "担当を取った" };
const privateWorld = { github, repo: async (nameWithOwner: string) => ({ nameWithOwner, visibility: "PRIVATE", isFork: false, defaultBranch: "main" }) } as unknown as World;
const claimAs = async (claims: Claims, agentId: string) => {
  const input = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: `bun ${tracker.script} claim alice/x#3` }, agent_type: "implementer", agent_id: agentId, cwd: "/" };
  const output = (await guardTracker(policyOf(defaults), tracker, claims, privateWorld)(input as never, undefined, { signal: new AbortController().signal })) as Output;
  return output.hookSpecificOutput?.permissionDecision;
};

test("1通の中の2体が同じ issue の担当を取ろうとすると、後の1体は断られる", async () => {
  const claims = new Claims("cos:c-1:t", async () => taken, () => {});
  expect((await Promise.all([claimAs(claims, "i1"), claimAs(claims, "i2")])).sort()).toEqual(["allow", "deny"]);
});

test("別の会話の2体が同時に取ろうとして、台帳が両方に通しても、後の1体は断られる", async () => {
  const board = new Map();
  const make = (id: string) => new Claims(id, async () => taken, () => {}, [], 0, board);
  expect((await Promise.all([claimAs(make("cos:c-1:t"), "i1"), claimAs(make("cos:c-2:t"), "i2")])).sort()).toEqual(["allow", "deny"]);
});

function git(dir: string, ...args: string[]): { code: number; text: string } {
  const run = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode ?? -1, text: run.stdout.toString() + run.stderr.toString() };
}

function repoAt(name: string): string {
  const dir = join(projects, name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "最初");
  return dir;
}

test("同じ PR を2体が同時に検証しても worktree が重ならず、終わると片付く", async () => {
  const repo = repoAt("app");
  const paths: string[] = [];
  for (const id of ["v1", "v2"]) {
    const suffix = /verify-<番号>(\S*?)(?=[ 。、]|$)/m.exec(await start("verifier", id))?.[1] ?? "";
    const path = `${repo}.wt/verify-7${suffix}`;
    const command = `git -C ${repo} worktree add --detach ${path} HEAD`;
    expect(denial(await fire("PreToolUse", { agent_type: "verifier", agent_id: id, tool_name: "Bash", tool_input: { command } }))).toBeUndefined();
    expect(git(repo, "worktree", "add", "--detach", path, "HEAD")).toMatchObject({ code: 0 });
    writeFileSync(join(path, "証拠.txt"), id);
    paths.push(path);
  }
  await stop("verifier", "v1");
  expect(paths.map((path) => existsSync(path))).toEqual([false, true]);
  await stop("verifier", "v2");
  expect(git(repo, "worktree", "list").text.trim().split("\n").length).toBe(1);
});

test("implementer の worktree は、同じブランチか同じ場所だと git が後の1体を断る", () => {
  const repo = repoAt("impl");
  expect(git(repo, "worktree", "add", "-b", "3-fix", `${repo}.wt/fix`, "main").code).toBe(0);
  expect(git(repo, "worktree", "add", "-b", "3-fix", `${repo}.wt/other`, "main").code).not.toBe(0);
  expect(git(repo, "worktree", "add", "-b", "4-fix", `${repo}.wt/fix`, "main").code).not.toBe(0);
  expect(readdirSync(`${repo}.wt`)).toEqual(["fix"]);
});

afterAll(() => {
  Bun.spawnSync(["rm", "-rf", root]);
});
