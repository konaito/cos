import { existsSync } from "node:fs";
import { join } from "node:path";
import { App } from "./app.ts";
import { createFetch } from "./http.ts";
import { startExecGuard } from "./execguard/wire.ts";
import { floorOf } from "./floor.ts";
import { headOf } from "./version.ts";
import { currentPolicy } from "./claude.ts";
import { reportGh } from "./ghlimit.ts";
import { runCommand } from "./probe.ts";
import { surviveFaults } from "./processes.ts";
import { httpKind, StallWatch, stallsFile, work } from "./stalls.ts";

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

// 待ち受けは 127.0.0.1 だけにする。
const answer = createFetch(app, webRoot);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: app.config.port,
  idleTimeout: 0,
  fetch: (request, server) => work(httpKind(request.method, request.url), () => answer(request, server)),
});
new StallWatch({ file: stallsFile(app.config.home, app.config.port), version: app.version }).start();

// 更新役とのやり取り。会話を開き直す前に1回読み、後回しの間に立った場合は何も始めない。
const report = () => {
  try {
    work("report", () => gate.report(app.config.port, app.version, () => app.conversations.busy()));
  } catch (error) {
    console.error(`更新の状態を書けなかった: ${String(error)}`);
  }
};
report();
setInterval(report, 1000);
setInterval(() => void reportGh(runCommand).catch((error) => console.error(`gh の使用を記録できなかった: ${String(error)}`)), 10 * 60_000);
// 待ち受けに失敗したときは落とす。それより後の失敗では落とさない。
surviveFaults(processes);
// bot を始める前に、git と gh の確認役を立てる。
startExecGuard(app.config);

console.log(`CoS http://${server.hostname}:${server.port}`);
console.log(`bot の定義 ${app.config.agentsDir}`);
console.log(`作業場所 ${app.config.space}`);
console.log(`記録 ${app.config.home}`);
console.log(floorOf(app.config).awake.measuring ? "スリープは、Mac の2つの時計の差で測って経過時間から引く" : "時計を読めないので、スリープは経過時間から引かない");
console.log(`設定 ${app.config.settingsFile}${existsSync(app.config.settingsFile) ? "" : "（無い。既定で動く）"}`);
if (!app.config.github.owner) console.log("設定に github.owner が無いので、bot は GitHub に書き込まない");
// 始まり直す bot が同じ ID の控えを使うので、後片付けを先に済ませる。
Promise.resolve()
  .then(() => runs.recover(currentPolicy(app.config), app.conversations.pausedBots()))
  .catch((error) => console.error(`残っていた bot の後片付けができなかった: ${String(error)}`))
  .then(() => app.conversations.recover())
  .catch((error) => console.error(`前の会話の続きを始められなかった: ${String(error)}`));
