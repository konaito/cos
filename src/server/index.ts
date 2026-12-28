import { existsSync } from "node:fs";
import { join } from "node:path";
import { App } from "./app.ts";
import { createFetch } from "./http.ts";
import { floorOf } from "./floor.ts";
import { currentPolicy } from "./claude.ts";
import { surviveFaults } from "./processes.ts";

const app = new App();
const webRoot = join(app.config.repoRoot, "dist", "web");

const { processes, runs } = floorOf(app.config);
// 前の分を止められなくても、立ち上げる。
const stopped = await processes.stopLeftovers().catch((error) => {
  console.error(`前のサーバーが残した claude を止められなかった: ${String(error)}`);
  return 0;
});
if (stopped > 0) console.log(`前のサーバーが残した claude を${stopped}つ止めた`);

// 待ち受けは 127.0.0.1 だけにする。公開したサイトからは Cloudflare Tunnel を通って届く。
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: app.config.port,
  idleTimeout: 0,
  fetch: createFetch(app, webRoot),
});

// 待ち受けに失敗したときは落とす。それより後の失敗では落とさない。
surviveFaults(processes);

console.log(`CoS http://${server.hostname}:${server.port}`);
if (app.config.publicHosts.length > 0) console.log(`公開の Host ${app.config.publicHosts.join(", ")}`);
console.log(`bot の定義 ${app.config.agentsDir}`);
console.log(`作業場所 ${app.config.space}`);
console.log(`記録 ${app.config.home}`);
console.log(`設定 ${app.config.settingsFile}${existsSync(app.config.settingsFile) ? "" : "（無い。既定で動く）"}`);
if (!app.config.github.owner) console.log("設定に github.owner が無いので、bot は GitHub に書き込まない");
Promise.resolve()
  .then(() => runs.recover(currentPolicy(app.config)))
  .catch((error) => console.error(`残っていた bot の後片付けができなかった: ${String(error)}`));
app.conversations.recover().catch((error) => console.error(`前の会話の続きを始められなかった: ${String(error)}`));
