import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Policy } from "./access.ts";
import type { Config } from "./config.ts";
import { keptMemory, leftoverMemories, mergeMemory, openMemory } from "./memory.ts";
import { ownWorkDir, runningDir, verifyWorktreeName, verifyWorktreeOf } from "./workplace.ts";

const BOT_ID = /^[\w-]{1,64}$/;

type BotRunPlaces = Pick<Config, "home" | "space" | "projectsDir" | "agentsRoot">;
type Run = { memoryDir?: string; verifies: boolean };

// bot 1体の始まりと終わり。サーバーが落ちて終わりが来なかった分は、次に立てたときに recover で片付ける。
export class BotRuns {
  readonly #runs = new Map<string, Run>();

  constructor(private readonly places: BotRunPlaces) {}

  begin({ id, bot, resumed = false }: { id: string; bot: string; resumed?: boolean }, policy: Policy): string {
    if (!BOT_ID.test(id)) throw new Error(`bot の ID に使えない文字があります: ${id}`);
    const { memoryDir, access } = policy.of(bot);
    const verifies = access === "verify";
    this.#runs.set(id, { memoryDir, verifies });
    const own = ownWorkDir(this.places.space, bot, id);
    if (own !== undefined) mkdirSync(own, { recursive: true });
    const lines: string[] = [];
    if (memoryDir !== undefined) {
      lines.push(
        `記憶の写し: ${(resumed ? keptMemory(memoryDir, id) : undefined) ?? openMemory(memoryDir, id)}/`,
        `記憶は、${memoryDir}/ ではなく、上の写しの中の同じ名前のファイル（MEMORY.md など）を読み書きする。同じ名前の bot が同時に動くので、元のほうには書けない。写しに書いた分は、終わったときにサーバーが元の記憶へまとめる。`,
      );
    }
    if (verifies) {
      mkdirSync(runningDir(this.places.home), { recursive: true });
      writeFileSync(join(runningDir(this.places.home), id), "");
      lines.push(`自分で作る worktree の名前: ${verifyWorktreeName("<番号>", id)}`, "この名前の worktree は、終わったときにサーバーが消す。残したい証拠は、報告の文に書く。");
    }
    return lines.join("\n");
  }

  async end(id: string): Promise<void> {
    const run = this.#runs.get(id);
    if (!run) return;
    this.#runs.delete(id);
    await this.#settle(id, run);
  }

  async recover(policy: Policy, stillRunning: ReadonlySet<string> = new Set()): Promise<void> {
    const gone = (id: string) => BOT_ID.test(id) && !stillRunning.has(id) && !this.#runs.has(id);
    const memoryDirs = new Set(policy.agents.flatMap((agent) => policy.of(agent.name).memoryDir ?? []));
    for (const memoryDir of memoryDirs) {
      for (const id of leftoverMemories(memoryDir).filter(gone)) await this.#settle(id, { memoryDir, verifies: false });
    }
    const running = runningDir(this.places.home);
    for (const id of (existsSync(running) ? readdirSync(running) : []).filter(gone)) await this.#settle(id, { verifies: true });
  }

  // 片付けに失敗した物は残し、次に立てたときにもう一度試す。bot の結果は失敗にしない。
  async #settle(id: string, { memoryDir, verifies }: Run): Promise<void> {
    try {
      if (memoryDir !== undefined) mergeMemory(memoryDir, id);
      if (!verifies) return;
      for (const path of this.#worktreesOf(id)) await removeWorktree(path);
      rmSync(join(runningDir(this.places.home), id), { force: true });
    } catch (error) {
      console.error(`bot ${id} の後片付けができなかった: ${String(error)}`);
    }
  }

  #worktreesOf(id: string): string[] {
    const { projectsDir, agentsRoot } = this.places;
    const siblings = existsSync(projectsDir) ? readdirSync(projectsDir).filter((name) => name.endsWith(".wt")).map((name) => join(projectsDir, name)) : [];
    return [...new Set([...siblings, `${agentsRoot}.wt`])]
      .filter((dir) => existsSync(dir))
      .flatMap((dir) => readdirSync(dir).filter((name) => verifyWorktreeOf(name) === id).map((name) => join(dir, name)));
  }
}

async function removeWorktree(path: string): Promise<void> {
  const git = async (...args: string[]) => {
    const proc = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`${basename(path)} を消せない（${err.trim().slice(0, 200)}）`);
    return out.trim();
  };
  const common = await git("-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir");
  await git("--git-dir", common, "worktree", "remove", "--force", path);
}
