import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationSummary, ServerState } from "../../../../../src/shared/protocol.ts";
import { PROFILE, readState, REPO } from "./place.ts";
import { alive, commandOf, listenersOn, sh } from "./process.ts";
import { api, usesFakeClaude } from "./server.ts";

export async function doctor(): Promise<boolean> {
  const state = readState();
  const results: Array<[string, boolean, string]> = [];
  const add = (name: string, ok: boolean, detail = "") => results.push([name, ok, detail]);

  add("サーバーの pid が生きている", alive(state.pid), `pid ${state.pid}`);
  add("pid がこの検証の起動したサーバー", commandOf(state.pid).includes("src/server/index.ts"), commandOf(state.pid));
  const owners = listenersOn(state.port);
  add("ポートを聞いているのが自分の pid", owners.includes(state.pid), `port ${state.port} → ${owners.join(",") || "なし"}`);

  const serverState = await api<ServerState>(state, "/api/state").catch(() => undefined);
  add("/api/state が返る", serverState !== undefined);
  const throughSite = await fetch(`${state.siteUrl}/api/state`).then((response) => response.status, () => 0);
  const nobody = await fetch(`${state.siteUrl}/api/state?as=nobody`).then((response) => response.status, () => 0);
  add("サイトの Worker を通ってサーバーに届き、JWT が無ければ止まる", throughSite === 200 && nobody === 401, `${throughSite} と ${nobody}`);
  add("作業場所が一時ディレクトリの中", serverState?.space.startsWith(state.runDir) === true, serverState?.space ?? "");
  add("bot の定義の置き場が一時ディレクトリの中", serverState?.agentsDir.startsWith(state.runDir) === true, serverState?.agentsDir ?? "");

  const listing = sh(["ls", "-l", state.launcher]);
  const launcherBody = existsSync(state.launcher) ? readFileSync(state.launcher, "utf8") : "";
  add(
    "claude の起動コマンドが一時ディレクトリの偽物",
    listing.code === 0 && state.launcher.startsWith(state.runDir) && launcherBody.includes("fake-claude.ts"),
    listing.stdout || listing.stderr,
  );
  add("サーバーの環境が、その起動コマンドを指している", usesFakeClaude(state), `CAM_HOME=${state.camHome} COS_PROFILE=${PROFILE}`);

  const page = await fetch(`${state.url}/`).then(
    (response) => response.text(),
    () => "",
  );
  const built = join(REPO, "dist", "web", "index.html");
  add("画面がこの checkout のビルド", existsSync(built) && page === readFileSync(built, "utf8"), built);

  const conversations = await api<ConversationSummary[]>(state, "/api/conversations").catch(() => []);
  add("seed の会話が入っている", conversations.some((conversation) => conversation.id === "c-seed-two-bots"), `${conversations.length}本`);
  const browser = sh(["agent-browser", "--version"]);
  add("agent-browser が使える", browser.code === 0, browser.stdout);

  for (const [name, ok, detail] of results) console.log(`${ok ? "ok  " : "NG  "} ${name}${detail ? `（${detail}）` : ""}`);
  return results.every(([, ok]) => ok);
}
