import{ ThreadList, ThreadListNew, type ThreadListEntry } from "@/components/assistant-ui/elements/thread-list.aui";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarRail,
} from "@/components/ui/sidebar";
import type { AttentionItem } from "../../shared/attention.ts";
import { ATTENTION_NAME } from "../components/AttentionMark.tsx";
import type { BotSummary, ConversationSummary } from "../../shared/protocol.ts";
import { STATUS_LABEL } from "../lib/format.ts";
import { Link, navigate, paths, type Route } from "../lib/router.tsx";
import { countRunning } from "../lib/running.ts";
import type { Resource } from "../lib/useResource.ts";

const QUIET_STATUS = new Set(["running", "idle", "done", "aborted"]);

// items は優先順なので、最初の1件がその会話でいちばん急ぐ物。
function toEntry(conversation: ConversationSummary, runningBots: number, items: AttentionItem[]): ThreadListEntry {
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
    attention: items[0] && { kind: items[0].kind, label: items.map((item) => ATTENTION_NAME[item.kind]).join("、") },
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
  attention = [],
}: {
  route: Route;
  conversations: Resource<ConversationSummary[]>;
  bots: BotSummary[] | undefined;
  attention?: AttentionItem[];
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
              threads={conversations.data?.map((conversation) =>
                toEntry(
                  conversation,
                  countRunning(conversation.id, conversations.data, bots),
                  attention.filter((item) => item.conversationId === conversation.id),
                ),
              )}
              error={conversations.error}
              activeId={openId}
            />
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarRail />
    </Sidebar>
  );
}
