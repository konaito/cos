// 停止の記録の試験で、立てたサーバーに読み込ませる。SIGUSR2 を受けると主スレッドを塞ぐ。
import { work } from "../src/server/stalls.ts";

process.on("SIGUSR2", () => {
  work("test-block", () => {
    const until = performance.now() + Number(process.env.STALL_BLOCK_MS);
    while (performance.now() < until);
  });
});
