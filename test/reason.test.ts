import { describe, expect, test } from "bun:test";
import { keepUploads } from "../src/server/images.ts";
import { blockedBy } from "../src/server/links.ts";
import { withReason } from "../src/shared/reason.ts";

describe("失敗の文に理由を続ける", () => {
  test.each([
    ["会話がありません", "送信できませんでした。会話がありません。"],
    ["本文が空です", "送信できませんでした。本文が空です。"],
    ["このコマンドは会話にありません。読み込み直してください", "送信できませんでした。このコマンドは会話にありません。読み込み直してください。"],
    ["サーバーがディスクに書けないので、受け付けていません（ENOSPC）", "送信できませんでした。サーバーがディスクに書けないので、受け付けていません（ENOSPC）。"],
    ["記録を開けません（EACCES）。", "送信できませんでした。記録を開けません（EACCES）。"],
    ["HTTP 500", "送信できませんでした（HTTP 500）"],
    ["Failed to fetch", "送信できませんでした（Failed to fetch）"],
    ["messageId に使えない文字がある", "送信できませんでした（messageId に使えない文字がある）"],
    ["", "送信できませんでした"],
    ["ツールの接続（MCP）に失敗しました: cos（failed）", "送信できませんでした。ツールの接続（MCP）に失敗しました: cos（failed）。"],
  ])("%s", (reason, shown) => {
    expect(withReason("送信できませんでした", reason)).toBe(shown);
  });

  test("画像と続きの理由は、かっこに入れない", () => {
    const image = keepUploads("/nonexistent", [{ mediaType: "image/bmp" as "image/png", data: "AA==" }]);
    expect("reason" in image && withReason("送信できませんでした", image.reason)).toBe("送信できませんでした。対応している画像形式は PNG、JPEG、GIF、WebP だけです。");
    expect(withReason("送信できませんでした", blockedBy({ state: "missing", sessionId: "s" })!)).toBe("送信できませんでした。Claude Codeの記録（s）が見つからないので、続きを始めません。続きは新しい会話で頼んでください。");
  });
});
