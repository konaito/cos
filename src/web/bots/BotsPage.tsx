import { cn } from "@/lib/utils";
import type { BotSummary } from "../../shared/protocol.ts";
import { Link, paths } from "../lib/router.tsx";
import type { Resource } from "../lib/useResource.ts";
import { BotOverview, chip, Tags } from "./BotOverview.tsx";
import { PageState } from "./PageState.tsx";

function BotRow({ bot }: { bot: BotSummary }) {
  return (
    <li
      className="flex flex-col gap-2 py-5"
      data-bot-name={bot.name}
      data-loadable={String(bot.loadable)}
      data-entrance={String(bot.entrance)}
      data-origin={bot.origin}
      data-access={bot.access}
      data-clash={bot.clash ? "true" : undefined}
      data-loaded-last-run={bot.loadedLastRun === undefined ? undefined : String(bot.loadedLastRun)}
      data-job-count={bot.jobCount}
      data-memory-file-count={bot.memoryFileCount}
    >
      <h2 className="flex items-center gap-2 font-medium">
        <Link href={paths.bot(bot.name)} className="underline-offset-4 hover:underline">
          {bot.name}
        </Link>
        <Tags bot={bot} />
      </h2>
      <BotOverview bot={bot} />
    </li>
  );
}

export function BotsPage({ bots, agentsDir }: { bots: Resource<BotSummary[]>; agentsDir: string | undefined }) {
  return (
    <div className="flex flex-col gap-4" data-page="bots">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-medium tracking-tight">bot</h1>
        <p className="text-muted-foreground text-sm">
          チャットで「〇〇するbotを作って」と頼むと増えます。追加した定義の置き場は<code className={cn(chip, "mx-1 break-all")}>{`${agentsDir ?? ".claude/agents"}/local`}</code>です。
        </p>
      </header>
      {bots.data ? (
        <ul className="divide-y border-t">
          {bots.data.map((bot) => (
            <BotRow key={bot.file} bot={bot} />
          ))}
        </ul>
      ) : (
        <PageState resource={bots} what="botの一覧" />
      )}
    </div>
  );
}
