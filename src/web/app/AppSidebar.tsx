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
import type { BotSummary, ConversationSummary, UpdateState } from "../../shared/protocol.ts";
import { STATUS_LABEL } from "../lib/format.ts";
import type { ConnectionProblem } from "../lib/api.ts";
import { groupThreads } from "../lib/threadGroups.ts";
import { conversationIdOf, Link, navigate, paths, type Route } from "../lib/router.tsx";
import { countRunning } from "../lib/running.ts";
import type { Resource } from "../lib/useResource.ts";
import { UpdateStatus } from "./UpdateStatus.tsx";
import type { ScreenUpdate } from "./useScreenUpdate.ts";

const QUIET_STATUS = new Set(["running", "idle", "done", "aborted"]);

// items は優先順なので、最初の1件がその会話でいちばん急ぐ物。
// 対応待ちが読めている間は、失敗の印はその判定だけで出す。lastStatus は、後で解消した失敗も持ったままになる。
export function toEntry(conversation: ConversationSummary, runningBots: number, items: AttentionItem[], judged: boolean): ThreadListEntry {
  const status = conversation.running ? "running" : (conversation.lastStatus ?? "idle");
  return {
    id: conversation.id,
    href: paths.conversation(conversation.id),
    title: conversation.title,
    updatedAt: new Date(conversation.updatedAt),
    status,
    running: conversation.running,
    runningBots,
    problem: judged || QUIET_STATUS.has(status) ? undefined : STATUS_LABEL[status],
    attention: items[0] && {
      kind: items[0].kind,
      label: items.map((item) => ATTENTION_NAME[item.kind]).join("、"),
      acks: items.map(({ key, fingerprint }) => ({ key, fingerprint })),
    },
  };
}

// サイドバーを開いて検索が空のときに、上から見える順。
export function sidebarOrder(conversations: ConversationSummary[], attention: AttentionItem[], judged: boolean): string[] {
  const entries = conversations.map((conversation) => toEntry(conversation, 0, attention.filter((item) => item.conversationId === conversation.id), judged));
  return groupThreads(entries).flatMap((group) => group.threads.map((thread) => thread.id));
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
  attentionRead = false,
  update,
  connection,
  screen,
  onAcked,
}: {
  route: Route;
  conversations: Resource<ConversationSummary[]>;
  bots: BotSummary[] | undefined;
  attention?: AttentionItem[];
  attentionRead?: boolean;
  update?: UpdateState;
  connection?: ConnectionProblem;
  screen?: ScreenUpdate;
  onAcked: () => void;
}) {
  const openId = conversationIdOf(route);
  return (
    <Sidebar>
      <SidebarHeader>
        <div className="flex items-center">
          <Link href={paths.home} className="shrink-0 px-2.5 py-1.5 text-base font-semibold only:grow">
            CoS
          </Link>
          <UpdateStatus update={update} connection={connection} screen={screen} place="sidebar" />
        </div>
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
                  attentionRead,
                ),
              )}
              error={conversations.error}
              activeId={openId}
              onAcked={onAcked}
            />
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarRail />
    </Sidebar>
  );
}
