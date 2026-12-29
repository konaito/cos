import { useEffect, useRef } from "react";
import { useSidebar } from "@/components/ui/sidebar";
import type { ConversationSummary } from "../../shared/protocol.ts";
import { commit, NO_RECENT, step, visit, type Recent } from "../lib/recent.ts";
import { conversationIdOf, navigate, parseRoute, paths } from "../lib/router.tsx";
import { runsOn, shortcutOf, type Shortcut } from "../lib/shortcuts.ts";

const FOCUS_FRAMES = 30;
const SEARCH = '[data-slot="aui_thread-list-search"] input';

const openConversationId = () => conversationIdOf(parseRoute(window.location.pathname));

// 閉じた Sheet の中身や、開いた直後の Sheet は、フォーカスをまだ受けられないか、あとから持っていく。
function focusSoon(selector: string, frames = FOCUS_FRAMES): void {
  requestAnimationFrame(() => {
    document.querySelector<HTMLElement>(selector)?.focus();
    if (frames > 1) focusSoon(selector, frames - 1);
  });
}

// 狭い窓でサイドバーを閉じている間は一覧が無い。開くと検索は空に戻るので、会話の並びがそのまま見える並びになる。
function listedIds(conversations: ConversationSummary[] | undefined): string[] {
  const list = document.querySelector('[data-slot="aui_thread-list-root"]');
  if (!list) return conversations?.map((conversation) => conversation.id) ?? [];
  return [...list.querySelectorAll<HTMLElement>('[data-slot="aui_thread-list-item"]')].map((item) => item.dataset.conversationLink!);
}

function closeAttentionPanel(): void {
  document.querySelector<HTMLElement>('[data-part="attention-panel"] [data-slot="sheet-close"]')?.click();
}

export function Shortcuts({ conversationId, conversations }: { conversationId: string | undefined; conversations: ConversationSummary[] | undefined }) {
  const { isMobile, openMobile, setOpen, setOpenMobile, toggleSidebar } = useSidebar();
  const recent = useRef<Recent>(NO_RECENT);

  useEffect(() => {
    recent.current = visit(recent.current, conversationId);
  }, [conversationId]);

  const run = (shortcut: Shortcut) => {
    switch (shortcut.name) {
      case "new-conversation":
        closeAttentionPanel();
        setOpenMobile(false);
        navigate(paths.home);
        focusSoon('[data-testid="composer-input"]');
        return;
      case "attention":
        setOpenMobile(false);
        document.querySelector<HTMLElement>('[data-testid="attention-button"]')?.click();
        return;
      case "search":
        closeAttentionPanel();
        if (isMobile) setOpenMobile(true);
        else setOpen(true);
        focusSoon(SEARCH);
        return;
      case "toggle-sidebar":
        toggleSidebar();
        return;
      case "ack":
        // 一覧やサイドバーを重ねている間は、見出しのボタンが隠れているので動かさない。
        if (openMobile || document.querySelector('[data-part="attention-panel"]')) return;
        document.querySelector<HTMLElement>('[data-testid="attention-ack-here"]')?.click();
        return;
      case "open-nth": {
        const id = listedIds(conversations)[shortcut.index];
        if (id === undefined) return;
        closeAttentionPanel();
        navigate(paths.conversation(id));
        return;
      }
      case "recent": {
        const alive = (id: string) => conversations?.some((conversation) => conversation.id === id) ?? true;
        const next = step(recent.current, openConversationId(), shortcut.direction, alive);
        recent.current = next.recent;
        if (next.to === undefined) return;
        closeAttentionPanel();
        navigate(paths.conversation(next.to));
        return;
      }
    }
  };
  const latest = useRef(run);
  latest.current = run;

  useEffect(() => {
    const settle = () => {
      recent.current = commit(recent.current, openConversationId());
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey) settle();
      const shortcut = shortcutOf(event);
      if (!shortcut) return;
      event.preventDefault();
      event.stopPropagation();
      if (runsOn(shortcut, event.repeat)) latest.current(shortcut);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Control") settle();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", settle);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", settle);
    };
  }, []);

  return null;
}
