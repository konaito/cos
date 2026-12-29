import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { denyAgentsDirWrites } from "../src/server/guard.ts";
import { policy } from "./support.ts";

// hook は実在するフォルダだけを起点にするので、作り物の置き場を実際に作る。
const root = realpathSync(mkdtempSync(join(tmpdir(), "cos-location-")));
const home = join(root, ".cos");
const space = join(home, "space");
const work = join(space, "work", "project");
const repo = join(root, "repo");
const outside = join(root, "outside");
mkdirSync(join(work, "sub"), { recursive: true });
mkdirSync(join(space, ".claude", "agent-memory"), { recursive: true });
mkdirSync(repo);
mkdirSync(outside);
const git = (...args: string[]) => {
  const { exitCode, stderr } = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdout: "ignore", stderr: "pipe" });
  if (exitCode !== 0) throw new Error(stderr.toString());
};
git("init", "-q", work);
writeFileSync(join(work, "CLAUDE.md"), "project");
writeFileSync(join(space, "CLAUDE.md"), "settings");
symlinkSync(space, join(outside, "to-space"));
symlinkSync(join(space, "work"), join(outside, "to-work"));
symlinkSync(join(space, "CLAUDE.md"), join(work, "sub", "linked"));

const places = { agentsRoot: repo, home, space, settingsFile: join(home, "config.json") };

async function denied(command: string, cwd = space, where = places) {
  const output = (await denyAgentsDirWrites(policy, where)(
    { hook_event_name: "PreToolUse", agent_type: "implementer", tool_name: "Bash", tool_input: { command }, cwd } as never,
    undefined,
    { signal: new AbortController().signal },
  )) as { hookSpecificOutput?: { permissionDecision?: string } };
  return output.hookSpecificOutput?.permissionDecision === "deny";
}

describe("居場所が決まるコマンドは、そのフォルダから相対パスを解く", () => {
  const allowed = [
    `cd ${work} && git add README.md .gitignore CLAUDE.md`,
    `git -C ${work} add CLAUDE.md`,
    `git add ${work}/CLAUDE.md`,
    `git -C ${work} add ${work}/CLAUDE.md`,
    `git -C ${work} commit -m first CLAUDE.md`,
    `cd ${work} && git add CLAUDE.md && git commit -m 'first commit'`,
    `cd ${work} && git add CLAUDE.md && git commit -qm first && git status`,
    `cd ${work}/ && git add ./CLAUDE.md AGENTS.md .mcp.json`,
    `cd "${work}" && cat CLAUDE.md`,
    `cd ${outside} && cat CLAUDE.md 2>/dev/null && ls`,
    `git -C ${work} status && git -C ${work} log --oneline -3 -- CLAUDE.md`,
  ];
  test.each(allowed)("通す: %s", async (command) => expect(await denied(command)).toBe(false));
});

describe("git は、作業ツリーの根からもパスを解く", () => {
  const made = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    return dir;
  };

  test("別の場所の worktree でも通す", async () => {
    const main = made("linked-main");
    git("init", "-q", main);
    git("-C", main, "commit", "-q", "--allow-empty", "-m", "first");
    git("-C", main, "worktree", "add", "-q", join(root, "linked"));
    mkdirSync(join(root, "linked", "sub"));
    expect(await denied(`git -C ${root}/linked add CLAUDE.md .claude/skills/a.md`)).toBe(false);
    expect(await denied(`cd ${root}/linked/sub && git add CLAUDE.md`)).toBe(false);
  });

  test.each([["space", "CLAUDE.md"], ["home", "config.json"], ["symlink", "CLAUDE.md"]])("根が守る場所を含む repo は止める: %s", async (kind, file) => {
    const dir = made(`root-${kind}`);
    git("init", "-q", dir);
    git("-C", dir, "config", "core.worktree", { space, home, symlink: join(outside, "to-space") }[kind]!);
    expect(await denied(`git -C ${dir} add ${file}`)).toBe(true);
    expect(await denied(`cd ${dir} && git add ${file} && git diff --cached`)).toBe(true);
    expect(await denied(`git -C ${dir} add ${file}`, outside)).toBe(true);
  });

  test("上のフォルダが repo なら、その根からも解く", async () => {
    const top = made("nested");
    const nestedSpace = join(top, "space");
    const plain = join(nestedSpace, "work", "plain");
    mkdirSync(plain, { recursive: true });
    git("init", "-q", nestedSpace);
    const where = { ...places, home: top, space: nestedSpace };
    expect(await denied(`git -C ${plain} diff HEAD:README.md HEAD:CLAUDE.md`, nestedSpace, where)).toBe(true);
  });

  test("根を聞けないフォルダと、同じ文の中で作る repo は、全部の起点で調べる", async () => {
    const dir = made("no-repo");
    expect(await denied(`git -C ${dir} add CLAUDE.md`)).toBe(true);
    expect(await denied(`cd ${dir} && git init -q && git add CLAUDE.md`)).toBe(true);
    expect(await denied(`cd ${dir} && git init -q`)).toBe(false);
  });
});

describe("起点を絞らないとき", () => {
  test("cwd が守る場所の中", async () => {
    expect(await denied(`cd ${space} && cat CLAUDE.m?`, join(space, ".claude"))).toBe(true);
  });

  test("git を起動できない", async () => {
    const path = process.env.PATH;
    process.env.PATH = "/nonexistent";
    try {
      expect(await denied(`git -C ${work} add CLAUDE.md`)).toBe(true);
    } finally {
      process.env.PATH = path;
    }
  });
});

describe("守りは緩めない", () => {
  const stopped = {
    "cd が失敗しても後ろが動く形": [
      `cd ${work}; cat CLAUDE.md`,
      `cd ${work} || cat CLAUDE.md`,
      `cd ${work}\ncat CLAUDE.md`,
      `cd ${work} && ls; cat CLAUDE.md`,
      `cd ${work} && ls || cat CLAUDE.md`,
      `cd ${work} & cat CLAUDE.md`,
    ],
    "サブシェル、パイプ": [`(cd ${work}) && cat CLAUDE.md`, `cd ${work} | cat CLAUDE.md`, `true | cd ${work} && cat CLAUDE.md`, `cd ${work} && ls | xargs cat CLAUDE.md`],
    "行き先が決まらない cd": [
      `cd $DIR && cat CLAUDE.md`,
      `cd "$DIR" && cat CLAUDE.md`,
      `cd $(echo ${work}) && cat CLAUDE.md`,
      "cd `pwd` && cat CLAUDE.md",
      "cd - && cat CLAUDE.md",
      "cd && cat CLAUDE.md",
      "cd work/project && cat CLAUDE.md",
      `cd ${outside}/missing && cat CLAUDE.md`,
      `cd ${work}/CLAUDE.md && cat CLAUDE.md`,
      `cd ${space}/work/proj* && cat CLAUDE.md`,
      `cd -P ${work} && cat CLAUDE.md`,
      `cd ${work} extra && cat CLAUDE.md`,
    ],
    "守る場所に着く cd": [
      `cd ${space} && cat CLAUDE.md`,
      `cd ${home} && cat space/CLAUDE.md`,
      `cd ${root} && cat .cos/space/CLAUDE.md`,
      `cd ${work} && cat ../../CLAUDE.md`,
      `cd ${work} && cat sub/../../../CLAUDE.md`,
      `cd ${space}/work/.. && cat CLAUDE.md`,
      `cd ${outside}/to-space && cat CLAUDE.md`,
      `cd ${outside}/to-work && cat ../CLAUDE.md`,
      `cd ${outside} && cat to-space/CLAUDE.md`,
      `cd ${outside} && cat to-work/../CLAUDE.md`,
      `cd ${work} && cat sub/linked`,
      `cd ${root}/.COS/space && cat CLAUDE.md`,
      `cd /System/Volumes/Data${space} && cat CLAUDE.md`,
      `git -C ${space} add CLAUDE.md`,
      `git -C ${outside}/to-space add CLAUDE.md`,
    ],
    "cd が2回以上": [
      `cd ${space} && cd ${work} && cat ${space}/CLAUDE.md`,
      `cd ${work} && cd ${space} && cat CLAUDE.md`,
      `cd ${outside} && cd ${space} && cat CLAUDE.md`,
      `cd ${work} && cd ../.. && cat CLAUDE.md`,
      `cd ${work} && cd ${outside} && cat CLAUDE.md`,
      `cd ${work} && pushd ${space} && cat CLAUDE.md`,
    ],
    "守る場所を直接指す": [`cd ${work} && cat ${space}/CLAUDE.md`, `git -C ${work} add ${space}/CLAUDE.md`, `cd ${work} && git add --pathspec-from-file=${space}/CLAUDE.md`],
    "git -C の起点が効かない形": [
      `git -C ${work} status && cat CLAUDE.md`,
      `git -C ${work} status > CLAUDE.md`,
      `git -C ${work} --work-tree=${space} add CLAUDE.md`,
      `git -C ${work} --work-tree ../.. add CLAUDE.md`,
      `git -C ${work} -C ../.. add CLAUDE.md`,
      `git -C ${work} -c core.worktree=${space} add CLAUDE.md`,
      `git --git-dir ${work}/.git -C ${work} add CLAUDE.md`,
      `git -C ${work} checkout -- CLAUDE.md`,
      `git -C ${work} diff --output=CLAUDE.md`,
      `git -C ${work} diff --out=CLAUDE.md`,
      `git -C ${work} init --separate-git-dir ${outside}/x CLAUDE.md`,
      `GIT_WORK_TREE=${space} git -C ${work} add CLAUDE.md`,
    ],
    "同じコマンドでフォルダや symlink を作る、差し替える": [
      `cd ${outside} && rm to-work && ln -s ${space} to-work && cat CLAUDE.md`,
      `cd ${work} && mkdir x && cat CLAUDE.md`,
      `cd ${work} && git checkout other && cat CLAUDE.md`,
    ],
    "ほかの形": [`cd ${work} && cat ~-/CLAUDE.md CLAUDE.md`, `cd ${work} && bash -c 'cd ..' && cat CLAUDE.md`, `cd ${work} && tee CLAUDE.md`],
  };
  for (const [kind, commands] of Object.entries(stopped)) {
    test.each(commands)(`止める（${kind}）: %s`, async (command) => expect(await denied(command)).toBe(true));
  }

  test("~ で守る場所を指す形は止める", async () => {
    // 実在しない名前を使い、手元の本物の置き場には触れない。
    const fake = join(homedir(), "cos-guard-nonexistent");
    const where = { ...places, home: fake, space: join(fake, "space") };
    for (const command of [`cd ${work} && cat ~/cos-guard-nonexistent/space/CLAUDE.md`, `git -C ${work} add "$HOME/cos-guard-nonexistent/space/CLAUDE.md"`]) {
      expect(await denied(command, space, where)).toBe(true);
    }
  });

  test("置き場の中の共有の記憶と指示の区別は変えない", async () => {
    expect(await denied(`cd ${space}/.claude && cat settings.json`)).toBe(true);
    expect(await denied(`cd ${space}/.claude/agent-memory && ls`)).toBe(false);
  });
});
