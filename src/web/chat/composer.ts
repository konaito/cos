import type { AssistantRuntime, AttachmentAdapter } from "@assistant-ui/react";
import { extensionOf } from "../../shared/files.ts";
import type { DraftImage } from "../lib/attach.ts";
import { EMPTY_DRAFT, type Draft } from "../model/handoff.ts";
import type { FileRef } from "../model/timeline.ts";

export type Composer = { read: () => Draft; write: (draft: Draft) => void; attach: (image: DraftImage) => void; attachFile: (file: FileRef) => void; setText: (text: string) => void };

export const NO_COMPOSER: Composer = { read: () => EMPTY_DRAFT, write: () => undefined, attach: () => undefined, attachFile: () => undefined, setText: () => undefined };

// 画像とファイルは貼り付けとドロップで読み込んでから添えるので、ファイルをそのまま受ける口は使わない。
const unused = () => Promise.reject(new Error("画像とファイルは貼り付けかドロップで添える"));
export const ATTACHMENTS: AttachmentAdapter = { accept: "*", add: unused, send: unused, remove: () => Promise.resolve() };

export function composerOf(runtime: AssistantRuntime): Composer {
  const attach = ({ name, src }: DraftImage) =>
    void runtime.thread.composer.addAttachment({ id: crypto.randomUUID(), type: "image", name, contentType: src.slice("data:".length, src.indexOf(";")), content: [{ type: "image", image: src }] });
  const attachFile = ({ name, src }: FileRef) => {
    const mimeType = extensionOf(name) === "pdf" ? "application/pdf" : "text/plain";
    void runtime.thread.composer.addAttachment({ id: crypto.randomUUID(), type: "document", name, contentType: mimeType, content: [{ type: "file", data: src, mimeType, filename: name }] });
  };
  const setText = (text: string) => {
    runtime.thread.composer.setText(text);
    document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.focus();
  };
  return {
    setText,
    read: () => {
      const { text, attachments } = runtime.thread.composer.getState();
      const parts = attachments.flatMap(({ name, content }) => (content ?? []).map((part) => ({ name, part })));
      return {
        text,
        images: parts.flatMap(({ name, part }) => (part.type === "image" ? [{ name, src: part.image }] : [])),
        files: parts.flatMap(({ name, part }) => (part.type === "file" ? [{ name, src: part.data }] : [])),
      };
    },
    write: ({ text, images, files }) => {
      setText(text);
      if (runtime.thread.composer.getState().attachments.length > 0) void runtime.thread.composer.clearAttachments();
      images.forEach(attach);
      files.forEach(attachFile);
    },
    attach,
    attachFile,
  };
}
