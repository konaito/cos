export type Root = { id: string; status: string; loaded: string; runningJobs: number } | null;
export type Card = { id: string; bot: string; status: string; parts: string[]; live: number; tools: number; steps: number };

const COS_TEXT = `[data-slot="aui_assistant-message-content"] > .aui-md`;
export const CLOSED_CARD = `[data-job-id] > [data-slot="task-card-header"] > button[aria-expanded="false"]`;
export const TOGGLE_BAR = '[data-testid="toggle-bot-bar"]';
export const BAR = `(() => {
  const toggle = document.querySelector('${TOGGLE_BAR}');
  const bar = document.querySelector('[data-part="bot-bar"]');
  return {
    count: toggle ? Number(toggle.dataset.runningCount) : null,
    expanded: toggle?.getAttribute("aria-expanded") ?? null,
    open: bar !== null && !bar.hidden,
    bots: Object.fromEntries([...document.querySelectorAll("[data-bar-bot]")].map((e) => [e.dataset.barBot, Number(e.dataset.runningJobs)])),
  };
})()`;
export type Bar = { count: number | null; expanded: string | null; open: boolean; bots: Record<string, number> };
// バーが画面の中にあり、入力欄を塞がず、横にはみ出さないこと。
export const BAR_LAYOUT = `(() => {
  const bar = document.querySelector('[data-part="bot-bar"]').getBoundingClientRect();
  const input = document.querySelector('[data-testid="composer-input"]').getBoundingClientRect();
  return { inside: bar.left >= 0 && bar.right <= innerWidth && bar.top >= 0 && bar.bottom <= innerHeight, clearOfComposer: bar.bottom <= input.top || bar.left >= input.right, overflow: document.documentElement.scrollWidth - innerWidth };
})()`;

// bot の稼働のカードは右のバーにだけある。
export const CARDS_IN_CHAT = `document.querySelectorAll('[data-conversation-id] :is([data-job-id], [data-slot="task-card"])').length`;
export const FOCUSED = (jobId: string) => `(() => { const card = document.getElementById(${JSON.stringify(`job-${jobId}`)}); const box = card?.getBoundingClientRect(); return { focused: card?.dataset.focused === "true", visible: box !== undefined && box.height > 0 && box.bottom > 0 && box.top < innerHeight, hash: location.hash }; })()`;
export type Focused = { focused: boolean; visible: boolean; hash: string };
export const COMPOSER_READY = `(() => { const input = document.querySelector('[data-testid="composer-input"]'); return input !== null && !input.disabled && document.activeElement === input; })()`;
export const COMPOSING_ENTER = `(() => { const input = document.querySelector('[data-testid="composer-input"]'); input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); return input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true })) && input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); })()`;
export const ROOT = `(() => { const r = document.querySelector("[data-conversation-id]"); return r ? { id: r.dataset.conversationId, status: r.dataset.runStatus, loaded: r.dataset.loaded, runningJobs: Number(r.dataset.runningJobs) } : null; })()`;
export const CARDS = `[...document.querySelectorAll('[data-part="job-list"] > [data-job-id]')].reverse().flatMap((top) => [top, ...top.querySelectorAll("[data-job-id]")]).map((e) => ({ id: e.dataset.jobId, bot: e.dataset.botId, status: e.dataset.jobStatus, parts: [...e.querySelectorAll('[data-slot="task-card-transcript"] > [data-part]')].map((p) => p.dataset.part), live: e.querySelector('[data-part="live"]')?.textContent.length ?? 0, tools: e.querySelectorAll("[data-tool-id]").length, steps: Number(e.dataset.stepCount) }))`;
export const COUNTS = `({ users: document.querySelectorAll('[data-role="user"]').length, cos: document.querySelectorAll('[data-role="assistant"]').length, stop: document.querySelector('[data-testid="stop"]') !== null, notices: [...document.querySelectorAll('[data-part="run-notice"]')].map((e) => ({ status: e.dataset.status, interrupted: e.dataset.interrupted ?? "" })), banners: [...document.querySelectorAll('[data-testid="limit-banner"]')].map((e) => ({ resetsAt: e.dataset.resetsAt, expired: e.dataset.expired, source: e.dataset.source })) })`;
export const WATCH_STREAM = `(() => { window.__cosLengths = []; new MutationObserver(() => { const root = document.querySelector("[data-conversation-id]"); if (root?.dataset.runStatus !== "running") return; const all = document.querySelectorAll('[data-role="assistant"]'); const length = all[all.length - 1]?.querySelector('${COS_TEXT}')?.textContent.length ?? 0; const seen = window.__cosLengths; if (length > 0 && seen[seen.length - 1] !== length) seen.push(length); }).observe(document.body, { subtree: true, childList: true, characterData: true }); return true; })()`;
export const PAGE_DIAGNOSTICS = `({ href: location.href, sinceLoadMs: Math.round(performance.now()), root: { ...document.querySelector("[data-conversation-id]")?.dataset }, requests: performance.getEntriesByType("resource").filter((entry) => entry.name.includes("/api/")).slice(-14).map((entry) => [entry.name.replace(location.origin, ""), Math.round(entry.startTime), Math.round(entry.duration), entry.responseStatus]) })`;
export const LAST_COS_LENGTH = `(() => { const all = document.querySelectorAll('[data-role="assistant"]'); const last = all[all.length - 1]; return { status: document.querySelector("[data-conversation-id]")?.dataset.runStatus ?? "", length: last?.querySelector('${COS_TEXT}')?.textContent.length ?? 0 }; })()`;

export type Counts = {
  users: number;
  cos: number;
  stop: boolean;
  notices: Array<{ status: string; interrupted: string }>;
  banners: Array<{ resetsAt: string; expired: string; source: string }>;
};

export const PICKER = `(() => { const picker = document.querySelector('[data-part="model-picker"]'); if (!picker) return null; const model = picker.querySelector('[data-testid="model-select"]'); const effort = picker.querySelector('[data-testid="effort-select"]'); return { model: model.value, models: [...model.options].map((o) => o.value), effort: effort?.value ?? null, efforts: effort ? [...effort.options].map((o) => o.value) : [] }; })()`;
export type Picker = { model: string; models: string[]; effort: string | null; efforts: string[] } | null;

export const DRAFT = `document.querySelector('[data-testid="composer-input"]').value`;

export const FLOW = `[...document.querySelectorAll("[data-role]")].map((e) => (e.dataset.role === "user" ? e.textContent.trim() : "CoS"))`;

export const CONNECTION = `({ state: document.querySelector("[data-conversation-id]")?.dataset.connection ?? null, notice: document.querySelector('[data-part="connection-lost"]') !== null })`;
export type Connection = { state: string | null; notice: boolean };
