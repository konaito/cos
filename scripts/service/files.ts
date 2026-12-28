import type { Settings } from "../../src/server/settings.ts";

export const TUNNEL_EDGE_HOST = "region1.v2.argotunnel.com";

const escapeXml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// intervalSeconds があれば、見張らずにその間隔で起こし直す（更新役）。
export type Agent = { label: string; args: string[]; cwd: string; env: Record<string, string>; bootLog: string; intervalSeconds?: number };

// KeepAlive は付けない。起動し直すのは supervise.ts だけにして、失敗が続いたときに launchd が起こし直さないようにする
export function plist(agent: Agent): string {
  const strings = agent.args.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n");
  const env = Object.entries(agent.env)
    .map(([key, value]) => `    <key>${escapeXml(key)}</key><string>${escapeXml(value)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${escapeXml(agent.label)}</string>
  <key>ProgramArguments</key>
  <array>
${strings}
  </array>
  <key>WorkingDirectory</key><string>${escapeXml(agent.cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key><true/>
${agent.intervalSeconds ? `  <key>StartInterval</key><integer>${agent.intervalSeconds}</integer>\n` : ""}  <key>ExitTimeOut</key><integer>20</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>${escapeXml(agent.bootLog)}</string>
</dict>
</plist>
`;
}

export type Tunnel = { tunnelId: string; apiHost: string; accessTeam: string; apiAccessAud: string };

export function tunnelOf(service: Settings["service"]): Tunnel {
  const { tunnelId, apiHost, accessTeam, apiAccessAud } = service;
  if (!tunnelId || !apiHost || !accessTeam || !apiAccessAud) throw new Error("設定の service に、tunnelId、apiHost、accessTeam、apiAccessAud の全部が要る");
  return { tunnelId, apiHost, accessTeam, apiAccessAud };
}

export function tunnelConfig(port: number, credentialsFile: string, tunnel: Tunnel): string {
  return `tunnel: ${tunnel.tunnelId}
credentials-file: ${credentialsFile}
protocol: http2
ingress:
  - hostname: ${tunnel.apiHost}
    service: http://127.0.0.1:${port}
    originRequest:
      access:
        required: true
        teamName: ${tunnel.accessTeam}
        audTag:
          - ${tunnel.apiAccessAud}
  - service: http_status:404
`;
}
