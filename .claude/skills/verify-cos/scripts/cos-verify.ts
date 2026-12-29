#!/usr/bin/env bun
import { join } from "node:path";
import { cleanupRun, detach, start, wait, work } from "./lib/background.ts";
import { doctor } from "./lib/doctor.ts";
import { drive, FEATURES } from "./lib/drive.ts";
import { cleanup, launch } from "./lib/launch.ts";

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case "launch":
    await launch();
    break;
  case "doctor":
    process.exit((await doctor()) ? 0 : 1);
    break;
  case "drive":
    process.exit((await drive(rest)) ? 0 : 1);
    break;
  case "run":
  case "all":
    start(command === "all" ? ["all"] : rest);
    process.exit(await wait());
    break;
  case "wait":
    process.exit(await wait());
    break;
  case "cleanup":
    await cleanupRun();
    await cleanup();
    break;
  // ここから下は run が自分で呼ぶ。
  case "detach":
    detach(rest);
    break;
  case "work":
    await work(rest);
    break;
  case "lane": {
    await launch();
    let ok = false;
    try {
      ok = (await doctor()) && (await drive(rest));
    } finally {
      await cleanup();
    }
    process.exit(ok ? 0 : 1);
    break;
  }
  default:
    console.error(`使い方: bun ${join(".claude", "skills", "verify-cos", "scripts", "cos-verify.ts")} <run <機能…>|wait|cleanup|all|launch|doctor|drive <機能…>>（機能: ${FEATURES.join(", ")}）`);
    process.exit(2);
}
