import { existsSync } from "node:fs";
import { join } from "node:path";
import { App } from "./app.ts";
import { createFetch } from "./http.ts";
import { floorOf } from "./floor.ts";
import { seedGrants } from "./botmaker.ts";
import { headOf } from "./version.ts";
import { currentPolicy } from "./claude.ts";
import { surviveFaults } from "./processes.ts";

const app = new App();
// 起動した時の版。後で checkout が進んでも変わらない。
app.version = headOf(app.config.repoRoot);
const webRoot = join(app.config.repoRoot, "dist", "web");

const { processes, runs, gate } = floorOf(app.config);
// 前の分を止められなくても、立ち上げる。
const stopped = await processes.stopLeftovers().catch((error) => {
  console.error(`前のサーバーが残した claude を止められなかった: ${String(error)}`);
  return 0;
});
if (stopped > 0) console.log(`前のサーバーが残した claude を${stopped}つ止めた`);

// 許可の控えができる前に add_bot で足した bot を写す。bot が動き出す前に済ませる。
try {
  seedGrants(app.config);
} catch (error) {
  console.error(`足した bot の許可を写せなかった: ${String(error)}`);
}

// 待ち受けは 127.0.0.1 だけにする。公開したサイトからは Cloudflare Tunnel を通って届く。
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: app.config.port,
  idleTimeout: 0,
  fetch: createFetch(app, webRoot),
});

// 更新役とのやり取り。会話を開き直す前に1回読み、後回しの間に立った場合は何も始めない。
const report = () => {
  try {
    gate.report(app.config.port, app.version, () => app.conversations.busy());
  } catch (error) {
    console.error(`更新の状態を書けなかった: ${String(error)}`);
  }
};
report();
setInterval(report, 1000);
// 待ち受けに失敗したときは落とす。それより後の失敗では落とさない。
surviveFaults(processes);

console.log(`CoS http://${server.hostname}:${server.port}`);
if (app.config.publicHosts.length > 0) console.log(`公開の Host ${app.config.publicHosts.join(", ")}`);
console.log(`bot の定義 ${app.config.agentsDir}`);
console.log(`作業場所 ${app.config.space}`);
console.log(`記録 ${app.config.home}`);
console.log(`設定 ${app.config.settingsFile}${existsSync(app.config.settingsFile) ? "" : "（無い。既定で動く）"}`);
if (!app.config.github.owner) console.log("設定に github.owner が無いので、bot は GitHub に書き込まない");
// 始まり直す bot が同じ ID の控えを使うので、後片付けを先に済ませる。
Promise.resolve()
  .then(() => runs.recover(currentPolicy(app.config), app.conversations.pausedBots()))
  .catch((error) => console.error(`残っていた bot の後片付けができなかった: ${String(error)}`))
  .then(() => app.conversations.recover())
  .catch((error) => console.error(`前の会話の続きを始められなかった: ${String(error)}`));
