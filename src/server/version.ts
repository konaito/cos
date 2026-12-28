// このプロセスが読み込んだコードの版。git が無ければ分からない。
export function headOf(dir: string): string | undefined {
  if (!Bun.which("git")) return undefined;
  const result = Bun.spawnSync(["git", "-C", dir, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "ignore" });
  return result.exitCode === 0 ? result.stdout.toString().trim() : undefined;
}
