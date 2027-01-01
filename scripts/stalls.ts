// サーバーが残した停止の記録を読む。読むだけ。
//
//   bun scripts/stalls.ts [--port 4517] [--days <日数>] [--list]
//
// 置き場は COS_HOME（無ければ ~/.cos）の stalls/。
import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { cosHome } from "../src/server/settings.ts";
import { stallsFile, summarize, type Stall, type Up } from "../src/server/stalls.ts";

const { values } = parseArgs({ options: { port: { type: "string", default: "4517" }, days: { type: "string" }, list: { type: "boolean" } } });
const file = stallsFile(cosHome(), Number(values.port));
const since = values.days ? Date.now() - Number(values.days) * 86_400_000 : 0;

const records = [`${file}.1`, file]
  .filter((path) => existsSync(path))
  .flatMap((path) => readFileSync(path, "utf8").split("\n"))
  .flatMap((line) => {
    try {
      return [JSON.parse(line) as Stall | Up];
    } catch {
      return [];
    }
  })
  .filter((record) => Date.parse(record.at) >= since);

if (values.list) for (const record of records) if (record.type === "stall") console.log(JSON.stringify(record));
console.log(JSON.stringify(summarize(records), null, 2));
