import { useEffect, useState } from "react";
import { SUGGEST_MIN_LENGTH, type SuggestResponse } from "../../shared/launcher.ts";
import { api } from "../lib/api.ts";
import { HIDDEN_EVENT } from "./bridge.ts";
import { judgeKey, pauseFor, type Judged } from "./model.ts";

// 起こす合図を、打つたびには送らないための間隔。
const STANDBY_AGAIN_MS = 10_000;

export type Suggestion = { judged?: Judged; asking: boolean };
type Wires = {
  suggest: (text: string, signal: AbortSignal) => Promise<SuggestResponse>;
  standby: (on: boolean) => Promise<unknown>;
  change: (next: Suggestion) => void;
};

export class SuggestFlow {
  #judged?: Judged;
  #call?: { key: string; controller: AbortController };
  #timer?: ReturnType<typeof setTimeout>;
  #standbyAt?: number;

  constructor(private readonly wires: Wires) {}

  update(input: string, composing: boolean): void {
    const text = input.trim();
    const key = judgeKey(text);
    clearTimeout(this.#timer);
    if (text === "") {
      this.#drop();
      this.#judged = undefined;
      this.release();
      this.#tell();
      return;
    }
    const wanted = key.length >= SUGGEST_MIN_LENGTH && key !== this.#judged?.key && key !== this.#call?.key;
    if (wanted) this.#prepare();
    // 変換中の文字はまだ文ではないので、動いている呼び出しは止めずに、確定を待つ。
    if (composing || key === this.#call?.key) return;
    if (this.#call) {
      this.#drop();
      this.#tell();
    }
    if (wanted) this.#timer = setTimeout(() => this.#ask(text, key), pauseFor(text));
  }

  release(): void {
    if (this.#standbyAt === undefined) return;
    this.#standbyAt = undefined;
    this.#signal(false);
  }

  stop(): void {
    clearTimeout(this.#timer);
    this.#drop();
    this.release();
  }

  #prepare(): void {
    const now = Date.now();
    if (this.#standbyAt !== undefined && now - this.#standbyAt < STANDBY_AGAIN_MS) return;
    this.#standbyAt = now;
    this.#signal(true);
  }

  // 届かなくても、判定はそのまま呼べる。
  #signal(on: boolean): void {
    void this.wires.standby(on).catch(() => {});
  }

  #drop(): void {
    this.#call?.controller.abort();
    this.#call = undefined;
  }

  #tell(): void {
    this.wires.change({ judged: this.#judged, asking: this.#call !== undefined });
  }

  #ask(text: string, key: string): void {
    const call = { key, controller: new AbortController() };
    this.#call = call;
    // 起こしてあった1本は、この呼び出しが使う。
    this.#standbyAt = undefined;
    const settle = (response?: SuggestResponse) => {
      if (this.#call !== call) return;
      this.#call = undefined;
      if (response?.status === "ok") this.#judged = { key, best: response.best, near: response.near };
      this.#tell();
    };
    this.#tell();
    this.wires.suggest(text, call.controller.signal).then(settle, () => settle());
  }
}

export function useSuggest(input: string, composing: boolean): Suggestion {
  const [suggestion, setSuggestion] = useState<Suggestion>({ asking: false });
  const [flow] = useState(() => new SuggestFlow({ suggest: api.suggest, standby: api.standby, change: setSuggestion }));
  const text = input.trim();

  useEffect(() => flow.update(text, composing), [flow, text, composing]);
  useEffect(() => {
    const onHidden = () => flow.release();
    window.addEventListener(HIDDEN_EVENT, onHidden);
    return () => {
      window.removeEventListener(HIDDEN_EVENT, onHidden);
      flow.stop();
    };
  }, [flow]);

  return suggestion;
}
