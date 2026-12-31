// bun test の前に読み込む（bunfig.toml）。全部の試験なら、順番が来るまで待つ。
import { CONFINED } from "./update/confine.ts";

// 隔離の中では待たない。更新役は隔離の中の bun test を時間で打ち切り、失敗に数える。
// scripts/test-confined.ts は、隔離の外で順番を取る。
if (!process.env[CONFINED]) {
  const { commandLine, takeTurnFor } = await import("./lib/test-turn.ts");
  takeTurnFor(() => {
    const argv = commandLine();
    return argv.slice(argv.indexOf("test") + 1);
  }, process.cwd());
}
