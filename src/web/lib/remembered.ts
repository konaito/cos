import { useEffect, useState } from "react";
import type { ConversationSummary } from "../../shared/protocol.ts";
import type { Resource } from "./useResource.ts";

export const CONVERSATIONS_KEY = "cos.conversations";

const isSummary = (value: Partial<ConversationSummary> | null): value is ConversationSummary =>
  typeof value?.id === "string" && typeof value.title === "string" && !Number.isNaN(Date.parse(value.updatedAt ?? ""));

// 動いているかどうかは古くなるので、前回の値を使わない。
export function parseConversations(value: unknown): ConversationSummary[] | undefined {
  if (!Array.isArray(value) || !value.every(isSummary)) return undefined;
  return value.map((conversation) => ({ ...conversation, running: false, replying: false }));
}

function read<T>(key: string, parse: (value: unknown) => T | undefined): T | undefined {
  try {
    return parse(JSON.parse(localStorage.getItem(key) ?? "null"));
  } catch {
    return undefined;
  }
}

// 最初の返事が来るまで、前回ブラウザに残した値を出す。
export function useRemembered<T>(key: string, resource: Resource<T>, parse: (value: unknown) => T | undefined): Resource<T> {
  const [earlier] = useState(() => read(key, parse));
  const { data } = resource;
  useEffect(() => {
    if (data === undefined) return;
    try {
      localStorage.setItem(key, JSON.stringify(data));
    } catch {
      return;
    }
  }, [key, data]);
  return { ...resource, data: data ?? earlier };
}
