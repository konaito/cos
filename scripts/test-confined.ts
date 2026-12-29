// 更新役が新しい版を確かめるときと同じ隔離で、この checkout の bun test を流す。
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { confine, CONFINED, toolsPath } from "./update/confine.ts";

const scratch = mkdtempSync(join(tmpdir(), "cos-confined-"));
const tmp = join(scratch, "tmp");
mkdirSync(tmp);
const stage = resolve(import.meta.dir, "..");
const home = process.env.COS_HOME ?? join(homedir(), ".cos");
const { PATH, LANG } = process.env;
const env = { PATH: toolsPath(PATH), LANG, TMPDIR: tmp, HOME: scratch, COS_HOME: join(scratch, ".cos"), [CONFINED]: "1" };
const test = Bun.spawn(confine([process.execPath, "test", ...Bun.argv.slice(2)], { stage, scratch, home }), { cwd: stage, env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
const code = await test.exited;
rmSync(scratch, { recursive: true, force: true });
process.exit(code);
