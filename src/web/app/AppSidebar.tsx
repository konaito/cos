import { ArrowRightIcon } from "lucide-react";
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
import { countRunning } from "../lib/running.ts";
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

export function AppSidebar({
  route,
  conversations,
  bots,
}: {
  route: Route;
  conversations: Resource<ConversationSummary[]>;
  bots: BotSummary[] | undefined;
}) {
  const openId = route.name === "conversation" ? route.id : undefined;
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
      <SidebarFooter className="shrink-0">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              size="sm"
              className="text-muted-foreground"
              isActive={route.name === "bots"}
              render={<Link href={paths.bots} data-testid="nav-bots" aria-current={route.name === "bots" ? "page" : undefined} />}
            >
              <span className="min-w-0 flex-1 truncate">botの一覧</span>
              <ArrowRightIcon aria-hidden className="size-3!" />
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
