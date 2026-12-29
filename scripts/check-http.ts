import { networkInterfaces } from "node:os";
import { withTestServer } from "./lib/server.ts";

// 前の版の常駐の環境変数が残っていても、通らないことを見る。
const OUTSIDE_HOST = "cos-api.example";
const OUTSIDE_ORIGIN = "https://cos.example";

async function sh(cmd: string[]): Promise<{ out: string; code: number }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  return { out, code: await proc.exited };
}

async function status(args: string[]): Promise<string> {
  const { out } = await sh(["curl", "-s", "-o", "/dev/null", "-m", "5", "-w", "%{http_code}", ...args]);
  return out.trim();
}

const exitCode = await withTestServer({ label: "http", env: { COS_PUBLIC_HOSTS: OUTSIDE_HOST, COS_ALLOWED_ORIGINS: OUTSIDE_ORIGIN } }, async (server) => {
  const port = new URL(server.base).port;
  const listen = (await sh(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN"])).out
    .split("\n")
    .filter((line) => line.includes("(LISTEN)"))
    .map((line) => line.trim().split(/\s+/).at(-2) ?? "");
  const lanAddress = Object.values(networkInterfaces())
    .flat()
    .find((item) => item && item.family === "IPv4" && !item.internal)?.address;

  const json = ["-H", "content-type: application/json", "-d", "{}"];
  const checks: [string, string, string][] = [
    ["待ち受けのアドレス", JSON.stringify(listen), JSON.stringify([`127.0.0.1:${port}`])],
    ["GET /api/state", await status([`${server.base}/api/state`]), "200"],
    ["Host を偽った GET", await status(["-H", "Host: evil.example", `${server.base}/api/state`]), "403"],
    ["Origin の無い POST", await status([...json, `${server.base}/api/conversations`]), "403"],
    ["よその Origin の POST", await status(["-H", "Origin: http://evil.example", ...json, `${server.base}/api/conversations`]), "403"],
    ["自分の Origin で content-type が違う POST", await status(["-H", `Origin: ${server.base}`, "-H", "content-type: text/plain", "-d", "{}", `${server.base}/api/conversations`]), "415"],
    ["自分の Origin の POST", await status(["-H", `Origin: ${server.base}`, ...json, `${server.base}/api/conversations`]), "201"],
    ["無い会話の GET", await status([`${server.base}/api/conversations/c-none`]), "404"],
  ];
  if (lanAddress) checks.push([`LAN のアドレス ${lanAddress} からの接続`, await status([`http://${lanAddress}:${port}/api/state`]), "000"]);

  checks.push(
    ["手元でない Host の GET", await status(["-H", `Host: ${OUTSIDE_HOST}`, `${server.base}/api/state`]), "403"],
    ["手元でない Origin の POST", await status(["-H", `Origin: ${OUTSIDE_ORIGIN}`, ...json, `${server.base}/api/conversations`]), "403"],
  );

  let ok = true;
  for (const [name, got, want] of checks) {
    const pass = got === want;
    ok &&= pass;
    console.log(`${pass ? "OK" : "NG"} ${name}: ${got}（見込み ${want}）`);
  }
  if (!lanAddress) console.log("LAN のアドレスが無いので、外からの接続は試していない");
  console.log(ok ? "OK: 127.0.0.1 だけで待ち受け、Host と Origin を確かめている" : "NG");
  return ok ? 0 : 1;
});
process.exit(exitCode);
