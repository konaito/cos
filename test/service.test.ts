import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plist, tunnelConfig, tunnelOf } from "../scripts/service/files.ts";
import { CappedLog } from "../scripts/service/log.ts";
import { afterExit, EMPTY_HISTORY, HOUR_MS, MAX_EXITS_PER_HOUR, STABLE_MS } from "../scripts/service/policy.ts";

describe("常駐の再起動の決まり", () => {
  test("続けて3回すぐ終わったら、やめる", () => {
    const first = afterExit(EMPTY_HISTORY, 100, 0);
    const second = afterExit(first.history, 100, 1);
    const third = afterExit(second.history, 100, 2);
    expect([first.action, second.action, third.action]).toEqual(["retry", "retry", "give_up"]);
    expect(first.action === "retry" && second.action === "retry" && second.delayMs > first.delayMs).toBe(true);
  });

  test("しばらく動いてから終わったら、数え直す", () => {
    const second = afterExit(afterExit(EMPTY_HISTORY, 100, 0).history, 100, 1);
    expect(afterExit(second.history, STABLE_MS, 2)).toMatchObject({ action: "retry", history: { consecutive: 1 } });
  });

  test("動いては終わるのが1時間に重なったら、やめる", () => {
    let history = EMPTY_HISTORY;
    for (let i = 1; i < MAX_EXITS_PER_HOUR; i++) {
      const verdict = afterExit(history, STABLE_MS, i);
      expect(verdict.action).toBe("retry");
      history = verdict.history;
    }
    expect(afterExit(history, STABLE_MS, HOUR_MS - 1).action).toBe("give_up");
    expect(afterExit(history, STABLE_MS, HOUR_MS * 2).action).toBe("retry");
  });
});

test("ログは上限を超えると1世代だけ残して作り直す", () => {
  const dir = mkdtempSync(join(tmpdir(), "cos-log-"));
  const log = new CappedLog(join(dir, "a.log"), 100);
  for (let i = 0; i < 50; i++) log.write(`${String(i).padStart(9, "0")}\n`);
  expect(statSync(log.path).size).toBeLessThanOrEqual(100);
  expect(statSync(`${log.path}.1`).size).toBeLessThanOrEqual(100);
  expect(readFileSync(log.path, "utf8")).toEndWith("000000049\n");
  rmSync(dir, { recursive: true });
});

test("トンネルは Access の検証を必須にし、ほかの Host を流さない", () => {
  const config = tunnelConfig(4517, "/x/cred.json", tunnelOf({ tunnelId: "t-1", apiHost: "cos-api.example.com", accessTeam: "team", apiAccessAud: "aud-1" }));
  expect(config).toContain("service: http://127.0.0.1:4517\n    originRequest:\n      access:\n        required: true");
  expect(config).toContain("- hostname: cos-api.example.com");
  expect(config).toContain("\nprotocol: http2\n");
  expect(config.trimEnd()).toEndWith("- service: http_status:404");
  expect(() => tunnelOf({ apiHost: "cos-api.example.com" })).toThrow("tunnelId");
});

test("LaunchAgent は launchd に起こし直させない", () => {
  const text = plist({ label: "a", args: ["x", "a&b"], cwd: "/", env: { PATH: "/bin" }, bootLog: "/tmp/x" });
  expect(text).not.toContain("KeepAlive");
  expect(text).toContain("<string>a&amp;b</string>");
});

test("見張りは止める信号を子に渡し、子を残さない", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cos-supervise-"));
  const script = join(import.meta.dir, "..", "scripts", "service", "supervise.ts");
  const proc = Bun.spawn(["bun", "run", script, "--label", "t", "--dir", dir, "--", "sleep", "60"], { stdout: "ignore", stderr: "inherit" });
  const statePath = join(dir, "t.state.json");
  const read = () => (existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as { state: string; pid?: number }) : undefined);
  for (let i = 0; i < 100 && read()?.state !== "running"; i++) await Bun.sleep(50);
  const pid = read()?.pid;
  expect(pid).toBeNumber();
  proc.kill("SIGTERM");
  expect(await proc.exited).toBe(0);
  expect(read()?.state).toBe("stopped");
  expect(() => process.kill(pid as number, 0)).toThrow();
  rmSync(dir, { recursive: true });
});

test("見張りは続けて失敗したら知らせて自分を無効にする", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cos-giveup-"));
  const bin = join(dir, "bin");
  Bun.spawnSync(["mkdir", bin]);
  for (const name of ["launchctl", "notify"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "$@" >> "${dir}/${name}.txt"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const path = `${bin}:${process.env.PATH}`;
  expect(Bun.which("launchctl", { PATH: path })).toBe(join(bin, "launchctl"));
  const script = join(import.meta.dir, "..", "scripts", "service", "supervise.ts");
  const proc = Bun.spawn(["bun", "run", script, "--label", "t", "--dir", dir, "--", "sh", "-c", "echo boom >&2; exit 3"], {
    env: { ...process.env, PATH: path, COS_SERVICE_NOTIFY: join(bin, "notify"), COS_SERVICE_RETRY_SCALE: "0.01" },
    stdout: "ignore",
    stderr: "inherit",
  });
  expect(await proc.exited).toBe(0);
  const state = JSON.parse(readFileSync(join(dir, "t.state.json"), "utf8")) as Record<string, unknown>;
  expect(state).toMatchObject({ state: "given_up", failures: 3, lastError: "終了 3: boom" });
  expect(readFileSync(join(dir, "launchctl.txt"), "utf8")).toMatch(/^disable gui\/\d+\/t\n$/);
  expect(readFileSync(join(dir, "notify.txt"), "utf8")).toContain("t の再起動をやめた");
  rmSync(dir, { recursive: true });
});
