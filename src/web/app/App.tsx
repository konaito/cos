import { useCallback, useEffect } from "react";
import { Separator } from "@/components/ui/separator";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ConversationSummary } from "../../shared/protocol.ts";
import { BotDetailPage } from "../bots/BotDetailPage.tsx";
import { BotsPage } from "../bots/BotsPage.tsx";
import { ChatView } from "../chat/ChatView.tsx";
import { LimitBanner } from "../chat/LimitBanner.tsx";
import { Notice } from "../components/Notice.tsx";
import { api, connectionProblem, type ConnectionProblem } from "../lib/api.ts";
import { conversationIdOf, Link, parseRoute, paths, useLocation, type Route } from "../lib/router.tsx";
import { CONVERSATIONS_KEY, parseConversations, useRemembered } from "../lib/remembered.ts";
import { useResource, useSteady } from "../lib/useResource.ts";
import { AckHere } from "./AckHere.tsx";
import { AppSidebar } from "./AppSidebar.tsx";
import { AttentionButton } from "./Attention.tsx";
import { BotBar, BotBarToggle } from "./BotBar.tsx";
import { PermitNotice } from "./PermitNotice.tsx";
import { UpdateNotice, WaitingNotice } from "./UpdateNotice.tsx";
import { useBotBar } from "./useBotBar.ts";

const BOTS_IDLE_MS = 20_000;
const BOTS_RUNNING_MS = 2000;
const ATTENTION_MS = 5000;
const PROBLEM_GRACE_MS = 5000;

const PROBLEM_TEXT: Record<ConnectionProblem, string> = {
  unreachable: "サーバーにつながりません。Macのスリープか、サーバーの停止が考えられます。戻ると自動でつなぎ直します。",
};

function titleOf(route: Route, conversations: ConversationSummary[] | undefined): string {
  switch (route.name) {
    case "home":
      return "新しい会話";
    case "conversation":
      return conversations?.find((conversation) => conversation.id === route.id)?.title ?? "会話";
    case "bots":
      return "botの一覧";
    case "bot":
      return route.botName;
    case "unknown":
      return "ページが見つかりません";
  }
}

export function App() {
  const { pathname, hash } = useLocation();
  const route = parseRoute(pathname);
  const conversationId = conversationIdOf(route);
  const conversations = useRemembered(CONVERSATIONS_KEY, useResource(api.conversations, 4000), parseConversations);
  const anyRunning = conversations.data?.some((conversation) => conversation.running) ?? false;
  const state = useResource(api.state, 15_000);
  const bots = useResource(api.bots, anyRunning ? BOTS_RUNNING_MS : BOTS_IDLE_MS);
  const attention = useResource(api.attention, ATTENTION_MS, true);
  const title = titleOf(route, conversations.data);
  const pending = attention.data?.items.length ?? 0;
  const botBar = useBotBar(conversationId, hash, conversations.data, bots.data);
  const problem = useSteady(connectionProblem(conversations.reason), PROBLEM_GRACE_MS);
  // 会話の画面では、ChatView が会話の接続の切れを出す
  const shownProblem = problem === "unreachable" && route.name === "conversation" ? undefined : problem;

  const refreshConversations = conversations.refresh;
  const refreshState = state.refresh;
  const refreshBots = bots.refresh;
  const refreshAttention = attention.refresh;
  const onActivity = useCallback(() => {
    refreshConversations();
    refreshState();
    refreshBots();
    refreshAttention();
  }, [refreshConversations, refreshState, refreshBots, refreshAttention]);

  useEffect(() => refreshBots(), [route.name, anyRunning, refreshBots]);
  useEffect(() => {
    document.title = `${pending > 0 ? `(${pending}) ` : ""}${title} | CoS`;
  }, [title, pending]);

  return (
    <TooltipProvider>
      {/* --header-extra は、下の header がお知らせで高くなる分。右上に重ねるアクティビティが、その分だけ下がる */}
      <SidebarProvider className="relative h-dvh max-md:has-[header_[data-part=update-waiting]]:[--header-extra:1rem]" data-route={route.name}>
        <AppSidebar route={route} conversations={conversations} bots={bots.data} attention={attention.data?.items} update={state.data?.update} />
        <SidebarInset className="min-w-0 overflow-hidden">
          {/* 狭い幅では、お知らせがあるときだけ下に1行足す。広い幅のお知らせは2行までで収まるよう、文の切れ目より細くせず、足りない分は題を縮める */}
          <header className="relative flex h-12 shrink-0 items-center gap-2 border-b px-4 max-md:has-data-[part=update-waiting]:h-16 max-md:has-data-[part=update-waiting]:pb-4 max-sm:gap-1.5 max-sm:px-2">
            <SidebarTrigger aria-label="サイドバーの開閉" />
            <Separator orientation="vertical" className="mr-2 h-4 self-center! max-sm:hidden" />
            <p className="min-w-0 text-sm max-sm:line-clamp-2 max-sm:text-xs max-sm:break-all sm:truncate" data-part="page-title">
              {title}
            </p>
            <WaitingNotice update={state.data?.update} place="header" className="min-w-0 md:min-w-min md:*:whitespace-nowrap max-md:absolute max-md:inset-x-4 max-md:bottom-1 max-sm:inset-x-2 max-[22.5rem]:text-[11px]" />
            <div className="ms-auto flex shrink-0 items-center gap-2 max-sm:gap-1">
              <AckHere attention={attention} conversationId={conversationId} />
              <AttentionButton attention={attention} limit={state.data?.limit} />
              <BotBarToggle bar={botBar} />
            </div>
          </header>
          {shownProblem && (
            <div className="px-4 pt-3">
              <Notice tone="error" role="alert" data-part="connection-problem" data-problem={shownProblem} title={PROBLEM_TEXT[shownProblem]} />
            </div>
          )}
          <UpdateNotice update={state.data?.update} />
          <PermitNotice />
          <div className="min-h-0 flex-1">
            {route.name === "home" || route.name === "conversation" ? (
              <ChatView
                key={route.name === "conversation" ? route.id : "new"}
                id={conversationId}
                serverLimit={state.data?.limit}
                bots={bots.data}
                onActivity={onActivity}
                botBar={{ host: botBar.host, report: botBar.report }}
                unread={attention.data?.items.find((item) => item.kind === "review" && item.conversationId === conversationId)}
                onRead={refreshAttention}
              />
            ) : (
              <div className="h-full overflow-y-auto">
                <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-8">
                  <LimitBanner serverLimit={state.data?.limit} />
                  {route.name === "bots" && <BotsPage bots={bots} agentsDir={state.data?.agentsDir} />}
                  {route.name === "bot" && <BotDetailPage key={route.botName} name={route.botName} />}
                  {route.name === "unknown" && (
                    <div className="flex flex-col gap-2" data-page="unknown">
                      <h1 className="text-2xl font-medium tracking-tight">ページが見つかりません</h1>
                      <Link href={paths.home} className="text-sm underline underline-offset-2">
                        新しい会話へ
                      </Link>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </SidebarInset>
        <BotBar bar={botBar} />
      </SidebarProvider>
    </TooltipProvider>
  );
}
