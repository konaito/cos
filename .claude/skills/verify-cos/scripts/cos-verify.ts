#!/usr/bin/env bun
import { join } from "node:path";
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
  case "cleanup":
    await cleanup();
    break;
  case "all": {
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
    console.error(`使い方: bun ${join(".claude", "skills", "verify-cos", "scripts", "cos-verify.ts")} <launch|doctor|drive [${FEATURES.join("|")}|all]|cleanup|all>`);
    process.exit(2);
}
