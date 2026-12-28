import { ArrowRightIcon, BotIcon, ChevronRightIcon } from "lucide-react";
import { CollapsibleContent, CollapsibleRoot, CollapsibleTrigger } from "@/components/assistant-ui/elements/collapsible-root";
import { collapsePanel } from "@/components/assistant-ui/elements/surfaces";
import { ThreadList, ThreadListNew, type ThreadListEntry } from "@/components/assistant-ui/elements/thread-list.aui";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
} from "@/components/ui/sidebar";
import { RunningRing } from "@/components/RunningRing";
import type { BotSummary, ConversationSummary, RunningJob } from "../../shared/protocol.ts";
import { STATUS_LABEL } from "../lib/format.ts";
import { Link, navigate, paths, type Route } from "../lib/router.tsx";
import { countRunning, runningJobsIn } from "../lib/running.ts";
import type { Resource } from "../lib/useResource.ts";

const QUIET_STATUS = new Set(["running", "idle", "done", "aborted"]);

function toEntry(conversation: ConversationSummary, runningBots: number): ThreadListEntry {
  const status = conversation.running ? "running" : (conversation.lastStatus ?? "idle");
  return {
    id: conversation.id,
    href: paths.conversation(conversation.id),
    title: conversation.title,
    updatedAt: new Date(conversation.updatedAt),
    status,
    running: conversation.running,
    runningBots,
    problem: QUIET_STATUS.has(status) ? undefined : STATUS_LABEL[status],
  };
}

function startNewConversation(): void {
  navigate(paths.home);
  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.focus());
}

function BotItem({ bot, jobs, active }: { bot: BotSummary; jobs: RunningJob[]; active: boolean }) {
  const [job, ...others] = jobs;
  const href = job ? paths.conversation(job.conversationId, job.jobId) : paths.bot(bot.name);
  return (
    <SidebarMenuItem data-sidebar-bot={bot.name} data-running-jobs={jobs.length}>
      <SidebarMenuButton size={job ? "lg" : "default"} isActive={active} render={<Link href={href} />}>
        {job ? <RunningRing count={jobs.length} className="-mx-[3px]" /> : <BotIcon aria-hidden />}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 leading-tight">
          <span className="truncate">{bot.name}</span>
          {job && (
            <span className="text-muted-foreground truncate text-xs">
              {job.description}
              {others.length > 0 && `、ほか${others.length}件`}
            </span>
          )}
        </span>
        {!job && <span className="text-muted-foreground shrink-0 text-xs">待機中</span>}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

export function AppSidebar({
  route,
  conversations,
  bots,
}: {
  route: Route;
  conversations: Resource<ConversationSummary[]>;
  bots: BotSummary[] | undefined;
}) {
  const callable = (bots ?? []).filter((bot) => bot.loadable && !bot.entrance);
  const openId = route.name === "conversation" ? route.id : undefined;
  const runningHere = countRunning(openId, conversations.data, bots);
  return (
    <Sidebar>
      <SidebarHeader>
        <Link href={paths.home} className="px-2.5 py-1.5 text-base font-semibold">
          CoS
        </Link>
        <ThreadListNew data-testid="new-conversation" data-active={route.name === "home" ? "true" : undefined} onClick={startNewConversation} />
      </SidebarHeader>
      <SidebarContent className="gap-0">
        <SidebarGroup>
          <SidebarGroupLabel>会話</SidebarGroupLabel>
          <SidebarGroupContent>
            <ThreadList
              threads={conversations.data?.map((conversation) => toEntry(conversation, countRunning(conversation.id, conversations.data, bots)))}
              error={conversations.error}
              activeId={openId}
            />
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="border-sidebar-border shrink-0 border-t">
        <CollapsibleRoot data-part="sidebar-bots">
          <SidebarGroupLabel
            render={<CollapsibleTrigger data-testid="toggle-bots" />}
            className="group/trigger hover:text-foreground w-full gap-1"
          >
            <ChevronRightIcon
              aria-hidden
              className="size-3! transition-transform duration-200 group-data-panel-open/trigger:rotate-90 motion-reduce:transition-none"
            />
            bot
            {runningHere > 0 && <RunningRing count={runningHere} className="ms-auto" />}
          </SidebarGroupLabel>
          <CollapsibleContent className={collapsePanel}>
            <div data-part="sidebar-bots-scroll" className="max-h-[40dvh] overflow-y-auto">
              <SidebarMenu>
                {callable.map((bot) => (
                  <BotItem
                    key={bot.name}
                    bot={bot}
                    jobs={runningJobsIn(openId, conversations.data, bot)}
                    active={route.name === "bot" && route.botName === bot.name}
                  />
                ))}
              </SidebarMenu>
            </div>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  size="sm"
                  isActive={route.name === "bots"}
                  render={<Link href={paths.bots} data-testid="nav-bots" aria-current={route.name === "bots" ? "page" : undefined} />}
                >
                  <span className="min-w-0 flex-1 truncate">一覧</span>
                  <ArrowRightIcon aria-hidden className="size-3!" />
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </CollapsibleContent>
        </CollapsibleRoot>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
