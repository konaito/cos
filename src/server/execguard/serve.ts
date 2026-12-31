import { dlopen, ptr } from "bun:ffi";
import type { Facts } from "./facts.ts";
import { judge, type Created, type Rules, type Session } from "./judge.ts";

// bsdinfo の 16 バイト目が親の pid。ps で全部を読むと、負荷が高いときに何十秒もかかる。
const PROC_PIDTBSDINFO = 3;
const BSDINFO_SIZE = 136;
let libc: ReturnType<typeof openLibc> | undefined;
const openLibc = () => dlopen("/usr/lib/libSystem.B.dylib", { proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" } });

export function parentOf(pid: number): number | undefined {
  const info = new Uint8Array(BSDINFO_SIZE);
  libc ??= openLibc();
  return libc.symbols.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0n, ptr(info), BSDINFO_SIZE) === BSDINFO_SIZE ? new DataView(info.buffer).getUint32(16, true) : undefined;
}

export type Lineage = {
  // その pid が、この接続の相手の側か。全部のプロセスを調べる lsof は、機械の状態で何分も返らないことがあるので使わない。
  owns: (pid: number, clientPort: number, serverPort: number) => Promise<boolean>;
  parent: (pid: number) => number | undefined;
};

// client が待つ時間より短くして、時間切れを決まりの断りと区別できる文で返す。
export const JUDGE_MS = 90_000;

const lineage: Lineage = {
  async owns(pid, clientPort, serverPort) {
    const child = Bun.spawn(["/usr/sbin/lsof", "-a", "-p", String(pid), "-nP", `-iTCP:${clientPort}`, "-sTCP:ESTABLISHED", "-Fn"], { stdout: "pipe", stderr: "ignore", timeout: JUDGE_MS, killSignal: "SIGKILL" });
    return (await new Response(child.stdout).text()).split("\n").includes(`n127.0.0.1:${clientPort}->127.0.0.1:${serverPort}`);
  },
  parent: parentOf,
};

export type Caller = (pid: number) => Session | undefined;

// つないできたプロセスを OS に聞き、親をたどって、サーバーが立てた claude に当てる。
// claimed は呼んだ側が名乗った pid で、OS がその接続の持ち主と認めたときだけ使う。
export async function identify(claimed: number, clientPort: number, serverPort: number, sessionOf: Caller, system: Lineage = lineage): Promise<{ session: Session; chain: number[] } | undefined> {
  if (!Number.isInteger(claimed) || claimed <= 1 || !(await system.owns(claimed, clientPort, serverPort))) return undefined;
  const chain: number[] = [];
  for (let at = claimed; at > 1 && chain.length < 64; at = system.parent(at) ?? 0) {
    chain.push(at);
    const session = sessionOf(at);
    if (session) return { session, chain };
  }
  return undefined;
}

export function serveGuard(sessionOf: Caller, rules: Rules, system: Lineage = lineage, limit = JUDGE_MS) {
  const created: Created[] = [];
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // 負荷が高いと相手を調べるのに10秒を超え、既定のままでは答える前に切れる。
    idleTimeout: 0,
    async fetch(request, server) {
      const from = server.requestIP(request)?.port;
      const late = Promise.withResolvers<{ deny: string }>();
      const timer = setTimeout(() => late.resolve({ deny: "時間内に確かめ終えられなかったので、実行していません。少し待ってから、同じコマンドをもう一度実行してください" }), limit);
      const decide = async () => {
        const { pid, cwd, facts } = (await request.json()) as { pid: number; cwd: string; facts: Facts };
        const caller = from === undefined ? undefined : await identify(pid, from, server.port!, sessionOf, system);
        if (!caller) return { deny: "どの bot が呼んだかを確かめられないので、書き込みは実行していません" };
        return judge(facts, { ...caller, cwd, created }, rules);
      };
      try {
        return Response.json(await Promise.race([decide(), late.promise]));
      } catch (error) {
        console.error(`確認役の判断に失敗した: ${String(error)}`);
        return Response.json({ deny: `通してよいかを確かめられませんでした（${String(error).slice(0, 200)}）` });
      } finally {
        clearTimeout(timer);
      }
    },
  });
}
