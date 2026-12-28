import { ArrowRightIcon, BotIcon, ChevronRightIcon, Loader2Icon } from "lucide-react";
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
import type { BotSummary, ConversationSummary } from "../../shared/protocol.ts";
import { STATUS_LABEL } from "../lib/format.ts";
import { Link, navigate, paths, type Route } from "../lib/router.tsx";
import type { Resource } from "../lib/useResource.ts";

const QUIET_STATUS = new Set(["running", "idle", "done", "aborted"]);

function toEntry(conversation: ConversationSummary): ThreadListEntry {
  const status = conversation.running ? "running" : (conversation.lastStatus ?? "idle");
  return {
    id: conversation.id,
    href: paths.conversation(conversation.id),
    title: conversation.title,
    updatedAt: new Date(conversation.updatedAt),
    status,
    running: conversation.running,
    problem: QUIET_STATUS.has(status) ? undefined : STATUS_LABEL[status],
  };
}

function startNewConversation(): void {
  navigate(paths.home);
  requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.focus());
}

function BotItem({ bot, active }: { bot: BotSummary; active: boolean }) {
  const [job, ...others] = bot.runningJobs;
  const href = job ? paths.conversation(job.conversationId, job.jobId) : paths.bot(bot.name);
  return (
    <SidebarMenuItem data-sidebar-bot={bot.name} data-running-jobs={bot.runningJobs.length}>
      <SidebarMenuButton size={job ? "lg" : "default"} isActive={active} render={<Link href={href} />}>
        {job ? <Loader2Icon aria-hidden className="text-blue-500 animate-spin motion-reduce:animate-none" /> : <BotIcon aria-hidden />}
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
              threads={conversations.data?.map(toEntry)}
              error={conversations.error}
              activeId={route.name === "conversation" ? route.id : undefined}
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
          </SidebarGroupLabel>
          <CollapsibleContent className={collapsePanel}>
            <div data-part="sidebar-bots-scroll" className="max-h-[40dvh] overflow-y-auto">
              <SidebarMenu>
                {callable.map((bot) => (
                  <BotItem key={bot.name} bot={bot} active={route.name === "bot" && route.botName === bot.name} />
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
