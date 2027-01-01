import type { Hold } from "../lib/screenUpdate.ts";
import { handoffs } from "../model/handoff.ts";

const FIELDS = 'textarea, input:not([type="checkbox"], [type="radio"], [type="hidden"], [type="file"])';
const COMPOSER = '[data-testid="composer-input"]';
const VIEWPORT = '[data-slot="aui_thread-viewport"]';

// いまの画面で、読み直すと失われる物と、読み直しを待つ理由。
export function holdsOf(): Hold[] {
  const has = (selector: string) => document.querySelector(selector) !== null;
  // 入力欄の高さを測る隠れた写し（react-textarea-autosize）は、空でも値を持つので数えない。
  const filled = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(FIELDS)].filter((field) => field.value !== "" && field.getAttribute("aria-hidden") !== "true");
  const viewport = document.querySelector(VIEWPORT);
  const found: Array<[Hold, boolean]> = [
    // 送り終わっていない文がある間は、beforeunload が止められる（model/outbox.ts）。macOS のアプリも同じ聞き方をする。
    ["unsent", !window.dispatchEvent(new Event("beforeunload", { cancelable: true }))],
    ["attachments", has('[data-part="composer-images"] > *, [data-preparing="true"]')],
    ["carried", handoffs.pending()],
    ["fields", filled.some((field) => !field.matches(COMPOSER))],
    [
      "reading",
      (viewport !== null && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > 2) ||
        window.getSelection()?.isCollapsed === false ||
        has('[data-part="bot-bar"]:not([hidden])'),
    ],
    ["draft", filled.some((field) => field.matches(COMPOSER))],
    ["running", has('[data-run-status="running"], [data-running-jobs]:not([data-running-jobs="0"])')],
    ["page", has('[data-route]:not([data-route="home"], [data-route="conversation"])')],
  ];
  return found.flatMap(([hold, present]) => (present ? [hold] : []));
}
