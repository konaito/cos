import { expect, test } from "bun:test";
import { join } from "node:path";

// 柵のファイルは互いに読み込み合うので、読む順によっては、起動の途中で落ちる形になりうる。
test("サーバーのどのファイルから読み始めても、落ちない", async () => {
  const dir = join(import.meta.dir, "..", "src", "server");
  const files = [...new Bun.Glob("*.ts").scanSync(dir)].filter((file) => file !== "index.ts");
  expect(files.length).toBeGreaterThan(20);
  const failed = await Promise.all(
    files.map(async (file) => ((await Bun.spawn([process.execPath, "-e", `await import(${JSON.stringify(join(dir, file))})`], { stdout: "ignore", stderr: "ignore" }).exited) === 0 ? [] : [file])),
  );
  expect(failed.flat()).toEqual([]);
}, 30_000);
