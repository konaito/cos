import { type AddressInfo, createServer } from "node:net";

export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export function sh(cmd: string[], options: { cwd?: string; timeoutMs?: number; env?: Record<string, string | undefined> } = {}): { code: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(cmd, { cwd: options.cwd, env: options.env, timeout: options.timeoutMs ?? 120_000, stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode ?? 1, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString().trim() };
}

export function die(message: string): never {
  console.error(`verify-cos: ${message}`);
  process.exit(1);
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function commandOf(pid: number): string {
  return sh(["ps", "-p", String(pid), "-o", "command="]).stdout;
}

export function listenersOn(port: number): number[] {
  return sh(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"])
    .stdout.split("\n")
    .filter((line) => line !== "")
    .map(Number);
}

export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.on("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });
}

export function environmentOf(pid: number): string {
  return sh(["ps", "eww", "-p", String(pid), "-o", "command="]).stdout;
}

export async function stopProcess(pid: number, command: string): Promise<void> {
  if (!alive(pid)) return;
  if (!commandOf(pid).includes(command)) die(`pid ${pid} はこの検証のプロセスではないので、止めない: ${commandOf(pid)}`);
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + 5000;
  while (alive(pid) && Date.now() < deadline) await sleep(100);
  if (alive(pid)) process.kill(pid, "SIGKILL");
}
