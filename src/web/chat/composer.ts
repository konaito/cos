import type { AssistantRuntime, AttachmentAdapter } from "@assistant-ui/react";
import { ACCEPT, type DraftImage } from "../lib/attach.ts";
import { EMPTY_DRAFT, type Draft } from "../model/handoff.ts";

export type Composer = { read: () => Draft; write: (draft: Draft) => void; attach: (image: DraftImage) => void };

export const NO_COMPOSER: Composer = { read: () => EMPTY_DRAFT, write: () => undefined, attach: () => undefined };

// 画像は貼り付けとドロップで読み込んでから添えるので、ファイルをそのまま受ける口は使わない。
const unused = () => Promise.reject(new Error("画像は貼り付けかドロップで添える"));
export const ATTACHMENTS: AttachmentAdapter = { accept: ACCEPT, add: unused, send: unused, remove: () => Promise.resolve() };

export function composerOf(runtime: AssistantRuntime): Composer {
  const attach = ({ name, src }: DraftImage) =>
    void runtime.thread.composer.addAttachment({ id: crypto.randomUUID(), type: "image", name, contentType: src.slice("data:".length, src.indexOf(";")), content: [{ type: "image", image: src }] });
  return {
    read: () => {
      const { text, attachments } = runtime.thread.composer.getState();
      return { text, images: attachments.flatMap(({ name, content }) => (content ?? []).flatMap((part) => (part.type === "image" ? [{ name, src: part.image }] : []))) };
    },
    write: ({ text, images }) => {
      runtime.thread.composer.setText(text);
      if (runtime.thread.composer.getState().attachments.length > 0) void runtime.thread.composer.clearAttachments();
      images.forEach(attach);
      document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.focus();
    },
    attach,
  };
}
