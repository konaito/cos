import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/server/config.ts";
import { chooseProfile, leastBusy, parseCamUsage } from "../src/server/profile.ts";

function fakeCam(usageJson: string, profiles: string[]) {
  const camHome = mkdtempSync(join(tmpdir(), "cos-test-cam-"));
  const bin = join(camHome, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "cam"), `#!/bin/sh\ncat <<'JSON'\n${usageJson}\nJSON\n`);
  chmodSync(join(bin, "cam"), 0o755);
  for (const profile of profiles) writeFileSync(join(bin, profile), "#!/bin/sh\n");
  const config = loadConfig({ home: join(camHome, "home") });
  return { ...config, camHome, fixedProfile: undefined };
}

describe("parseCamUsage", () => {
  test("空いているアカウントを返す", () => {
    expect(parseCamUsage('{"best":"cto","choice":"normal","next_available":null,"accounts":[]}')).toEqual({
      best: "cto",
      nextAvailable: undefined,
      choice: "normal",
    });
  });

  test("choice が none なら、best があっても選ばない", () => {
    const usage = parseCamUsage('{"best":"coo","choice":"none","next_available":1798318200}');
    expect(usage.best).toBeUndefined();
    expect(usage.nextAvailable).toBe(1798318200);
  });

  test("choice が無い出力は受け付けない", () => {
    expect(() => parseCamUsage('{"best":"cto"}')).toThrow();
  });
});

describe("chooseProfile", () => {
  test("cam が選んだアカウントの起動用コマンドを返す", async () => {
    const config = fakeCam('{"best":"cto","choice":"normal","next_available":null}', ["cto"]);
    expect(await chooseProfile(config)).toEqual({ ok: true, profile: "cto", launcher: join(config.camHome, "bin", "cto") });
  });

  test("どのアカウントも尽きていれば、claude を呼ばずに戻る時刻を返す", async () => {
    const config = fakeCam('{"best":null,"choice":"none","next_available":1798318200}', ["cto"]);
    const choice = await chooseProfile(config);
    expect(choice.ok).toBe(false);
    if (!choice.ok) expect(choice.limit.resetsAt).toBe(1798318200);
  });

  test("起動用コマンドが無いアカウントは使わずに止める", async () => {
    const config = fakeCam('{"best":"ghost","choice":"normal","next_available":null}', []);
    await expect(chooseProfile(config)).rejects.toThrow("起動用コマンドがありません");
  });

  test("cam が無ければ、手元の claude をそのまま使う", async () => {
    const config = loadConfig({ camHome: undefined, claude: "/opt/claude" });
    expect(await chooseProfile(config)).toEqual({ ok: true, profile: "claude", launcher: "/opt/claude" });
  });

  test("アカウントを固定したときは cam usage を呼ばない", async () => {
    const config = { ...fakeCam("壊れた出力", ["coo"]), fixedProfile: "coo" };
    const choice = await chooseProfile(config);
    expect(choice.ok && choice.profile).toBe("coo");
  });
});

test("同時に動いている数を足して、いちばん空いているアカウントを選ぶ", () => {
  const accounts = [
    { name: "a", status: "ok", five_hour: 0, seven_day: 10 },
    { name: "b", status: "ok", five_hour: 15, seven_day: 10 },
    { name: "week", status: "ok", five_hour: 0, seven_day: 95 },
    { name: "dead", status: "error", five_hour: 0, seven_day: 0 },
  ];
  const json = JSON.stringify({ best: "a", choice: "normal", accounts });
  expect(leastBusy(json, new Map())).toBe("a");
  expect(leastBusy(json, new Map([["a", 2]]))).toBe("b");
  expect(leastBusy(json, new Map([["a", 2], ["b", 1]]))).toBe("a");
  expect(leastBusy(JSON.stringify({ best: null, choice: "none", accounts }), new Map())).toBeUndefined();
});

test("cam が返らないときは、打ち切ってエラーにする", async () => {
  const config = fakeCam("{}", []);
  writeFileSync(join(config.camHome, "bin", "cam"), "#!/bin/sh\nsleep 5\n");
  await expect(chooseProfile(config, new Map(), 100)).rejects.toThrow("返りませんでした");
});
