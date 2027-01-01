import { probe } from "./browser.ts";

export const INPUT = '[data-testid="composer-input"]';
export const NEW_CONVERSATION = '[data-testid="new-conversation"]';
export const CONVERSATION_LINKS = probe<number>(`document.querySelectorAll("[data-conversation-link]").length`);

export type Root = { id: string; status: string; loaded: string; runningJobs: number } | null;
export type Card = { id: string; bot: string; status: string; parts: string[]; live: number; tools: number; steps: number };

const COS_TEXT = `[data-slot="aui_assistant-message-content"] > .aui-md`;
export const CLOSED_CARD = `[data-job-id] > [data-slot="task-card-header"] > button[aria-expanded="false"]`;
export const TOGGLE_BAR = '[data-testid="toggle-bot-bar"]';
export const BAR = probe<Bar>(`(() => {
  const toggle = document.querySelector('${TOGGLE_BAR}');
  const bar = document.querySelector('[data-part="bot-bar"]');
  return {
    count: toggle ? Number(toggle.dataset.runningCount) : null,
    expanded: toggle?.getAttribute("aria-expanded") ?? null,
    open: bar !== null && !bar.hidden,
    bots: [...document.querySelectorAll('[data-part="job-list"] [data-job-id][data-job-status="running"]')].reduce((all, e) => ({ ...all, [e.dataset.botId]: (all[e.dataset.botId] ?? 0) + 1 }), {}),
  };
})()`);
export type Bar = { count: number | null; expanded: string | null; open: boolean; bots: Record<string, number> };
export type Fit = { inside: boolean; overflow: number };
export type BarLayout = Fit & { clearOfComposer: boolean };
// バーが画面の中にあり、入力欄を塞がず、横にはみ出さないこと。
export const BAR_LAYOUT = probe<BarLayout>(`(() => {
  const bar = document.querySelector('[data-part="bot-bar"]').getBoundingClientRect();
  const input = document.querySelector('[data-testid="composer-input"]').getBoundingClientRect();
  return { inside: bar.left >= 0 && bar.right <= innerWidth && bar.top >= 0 && bar.bottom <= innerHeight, clearOfComposer: bar.bottom <= input.top || bar.left >= input.right, overflow: document.documentElement.scrollWidth - innerWidth };
})()`);

// bot の稼働のカードは右のバーにだけある。
export const CARDS_IN_CHAT = probe<number>(`document.querySelectorAll('[data-conversation-id] :is([data-job-id], [data-slot="task-card"])').length`);
export const FOCUSED = (jobId: string) => probe<Focused>(`(() => { const card = document.getElementById(${JSON.stringify(`job-${jobId}`)}); const box = card?.getBoundingClientRect(); return { focused: card?.dataset.focused === "true", visible: box !== undefined && box.height > 0 && box.bottom > 0 && box.top < innerHeight, hash: location.hash }; })()`);
export type Focused = { focused: boolean; visible: boolean; hash: string };
export const COMPOSER_READY = probe<boolean>(`(() => { const input = document.querySelector('[data-testid="composer-input"]'); return input !== null && !input.disabled && document.activeElement === input; })()`);
export const COMPOSING_ENTER = probe<boolean>(`(() => { const input = document.querySelector('[data-testid="composer-input"]'); input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); return input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true })) && input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); })()`);
export const ROOT = probe<Root>(`(() => { const r = document.querySelector("[data-conversation-id]"); return r ? { id: r.dataset.conversationId, status: r.dataset.runStatus, loaded: r.dataset.loaded, runningJobs: Number(r.dataset.runningJobs) } : null; })()`);
export const CARDS = probe<Card[]>(`[...document.querySelectorAll('[data-part="job-list"] > [data-job-id]')].reverse().flatMap((top) => [top, ...top.querySelectorAll("[data-job-id]")]).map((e) => ({ id: e.dataset.jobId, bot: e.dataset.botId, status: e.dataset.jobStatus, parts: [...e.querySelectorAll('[data-slot="task-card-transcript"] > [data-part]')].map((p) => p.dataset.part), live: e.querySelector('[data-part="live"]')?.textContent.length ?? 0, tools: e.querySelectorAll("[data-tool-id]").length, steps: Number(e.dataset.stepCount) }))`);
export const COUNTS = probe<Counts>(`({ users: document.querySelectorAll('[data-role="user"]').length, cos: document.querySelectorAll('[data-role="assistant"]').length, stop: document.querySelector('[data-testid="stop"]') !== null, notices: [...document.querySelectorAll('[data-part="run-notice"]')].map((e) => ({ status: e.dataset.status, interrupted: e.dataset.interrupted ?? "" })), banners: [...document.querySelectorAll('[data-testid="limit-banner"]')].map((e) => ({ resetsAt: e.dataset.resetsAt, expired: e.dataset.expired, source: e.dataset.source })) })`);
export const WATCH_STREAM = probe<boolean>(`(() => { window.__cosLengths = []; new MutationObserver(() => { const root = document.querySelector("[data-conversation-id]"); if (root?.dataset.runStatus !== "running") return; const all = document.querySelectorAll('[data-role="assistant"]'); const length = all[all.length - 1]?.querySelector('${COS_TEXT}')?.textContent.length ?? 0; const seen = window.__cosLengths; if (length > 0 && seen[seen.length - 1] !== length) seen.push(length); }).observe(document.body, { subtree: true, childList: true, characterData: true }); return true; })()`);
export const PAGE_DIAGNOSTICS = probe<unknown>(`({ href: location.href, sinceLoadMs: Math.round(performance.now()), root: { ...document.querySelector("[data-conversation-id]")?.dataset }, requests: performance.getEntriesByType("resource").filter((entry) => entry.name.includes("/api/")).slice(-14).map((entry) => [entry.name.replace(location.origin, ""), Math.round(entry.startTime), Math.round(entry.duration), entry.responseStatus]) })`);
export const LAST_COS_LENGTH = probe<{ status: string; length: number }>(`(() => { const all = document.querySelectorAll('[data-role="assistant"]'); const last = all[all.length - 1]; return { status: document.querySelector("[data-conversation-id]")?.dataset.runStatus ?? "", length: last?.querySelector('${COS_TEXT}')?.textContent.length ?? 0 }; })()`);

export type Counts = {
  users: number;
  cos: number;
  stop: boolean;
  notices: Array<{ status: string; interrupted: string }>;
  banners: Array<{ resetsAt: string; expired: string; source: string }>;
};

export const PICKER = probe<Picker>(`(() => { const picker = document.querySelector('[data-part="model-picker"]'); if (!picker) return null; const model = picker.querySelector('[data-testid="model-select"]'); const effort = picker.querySelector('[data-testid="effort-select"]'); const provider = picker.querySelector('[data-testid="provider-select"]'); return { provider: provider.value, unavailable: [...provider.options].filter((o) => o.disabled).map((o) => o.value), blocked: picker.querySelector('[data-part="provider-blocked"]') !== null, model: model?.value ?? null, models: model ? [...model.options].map((o) => o.value) : [], effort: effort?.value ?? null, efforts: effort ? [...effort.options].map((o) => o.value) : [] }; })()`);
export type Picker = { provider: string; unavailable: string[]; blocked: boolean; model: string | null; models: string[]; effort: string | null; efforts: string[] } | null;

export const DRAFT = probe<string>(`document.querySelector('[data-testid="composer-input"]').value`);

export const FLOW = probe<string[]>(`[...document.querySelectorAll("[data-role]")].map((e) => (e.dataset.role === "user" ? e.textContent.trim() : "CoS"))`);

export const CONNECTION = probe<Connection>(`({ state: document.querySelector("[data-conversation-id]")?.dataset.connection ?? null, notice: document.querySelector('[data-part="connection-problem"]') !== null })`);
export type Connection = { state: string | null; notice: boolean };

// 見出しの、対応待ちのボタン。
export type Badge = { count: number | null; top: string; unsure: boolean; title: string } | null;
export const ATTENTION = probe<Badge>(`(() => { const b = document.querySelector('[data-testid="attention-button"]'); return b ? { count: b.dataset.count === "" ? null : Number(b.dataset.count), top: b.dataset.top, unsure: b.dataset.unsure === "true", title: document.title } : null; })()`);
