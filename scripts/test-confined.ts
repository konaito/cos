// 更新役が新しい版を確かめるときと同じ隔離で、この checkout の bun test を流す。
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { takeTurnFor } from "./lib/test-turn.ts";
import { confine, CONFINED, toolsPath } from "./update/confine.ts";

const stage = resolve(import.meta.dir, "..");
const args = Bun.argv.slice(2);
// 隔離の中の bun test は待たないので、順番はここで取る。
const turn = takeTurnFor(() => args, stage);
const scratch = mkdtempSync(join(tmpdir(), "cos-confined-"));
const tmp = join(scratch, "tmp");
mkdirSync(tmp);
const home = process.env.COS_HOME ?? join(homedir(), ".cos");
const { PATH, LANG } = process.env;
const env = { PATH: toolsPath(PATH), LANG, TMPDIR: tmp, HOME: scratch, COS_HOME: join(scratch, ".cos"), [CONFINED]: "1" };
const test = Bun.spawn(confine([process.execPath, "test", ...args], { stage, scratch, home }), { cwd: stage, env, stdio: ["ignore", "inherit", "inherit", ...(turn ? [turn.fd] : [])] });
// この包みが先に落ちても、試験が終わるまで順番は外れない。待つ側には、流れている試験の pid を見せる。
turn?.hold(test.pid);
const code = await test.exited;
rmSync(scratch, { recursive: true, force: true });
process.exit(code);
