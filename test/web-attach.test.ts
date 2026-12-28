import { describe, expect, test } from "bun:test";
import { filePaths, fittedSize, pastedFiles, uploadOf, withPaths } from "../src/web/lib/attach.ts";
import { joinDraft, Outbox } from "../src/web/model/outbox.ts";
import { applyEvents, EMPTY_TIMELINE } from "../src/web/model/timeline.ts";

const png = { name: "画面 1.png", type: "image/png" };
const text = { name: "メモ.txt", type: "text/plain" };

describe("貼り付け", () => {
  test("画像だけなら添え、文字だけなら任せる", () => {
    expect(pastedFiles([png], "")).toEqual([png]);
    expect(pastedFiles([], "こんにちは")).toBeUndefined();
  });

  test("表の写しは、絵が付いていても文字を貼る", () => {
    expect(pastedFiles([png], "a\tb")).toBeUndefined();
  });

  test("Finder で写したファイルは、画像なら添え、ほかは名前の文字を貼る", () => {
    expect(pastedFiles([png], "画面 1.png")).toEqual([png]);
    expect(pastedFiles([text], "メモ.txt")).toBeUndefined();
  });
});

describe("ドロップしたパス", () => {
  test("file: の URL だけを、空白と日本語を保って読む", () => {
    expect(filePaths("# 注\r\nfile:///tmp/%E7%A9%BA%E7%99%BD%20%E3%81%82.txt\r\nhttps://example.com/a\r\nfile://localhost/tmp/b/")).toEqual(["/tmp/空白 あ.txt", "/tmp/b/"]);
  });

  test("パスでない参照と、ほかの機械のファイルは使わない", () => {
    expect(filePaths("file:///.file/id=1.2\r\nfile://server/share/a\r\nfile:///bad%")).toEqual([]);
  });

  test("書きかけの文の次の行から、1行に1つ置く", () => {
    expect(withPaths("", ["/a b"])).toBe("/a b");
    expect(withPaths("見て", ["/a", "/b"])).toBe("見て\n/a\n/b");
  });
});

describe("画像つきの文", () => {
  test("長い辺を2000に収める", () => {
    expect(fittedSize(4000, 3000)).toEqual({ width: 2000, height: 1500 });
    expect(fittedSize(800, 600)).toEqual({ width: 800, height: 600 });
  });

  test("データの URL を、形式と中身に分ける", () => {
    expect(uploadOf("data:image/png;base64,AAAA")).toEqual({ mediaType: "image/png", data: "AAAA" });
  });

  test("ログの画像の名前は、待ちの文と発言で URL になる", () => {
    const at = "2026-12-01T00:00:00.000Z";
    const queued = applyEvents(EMPTY_TIMELINE, [{ kind: "user_queued", messageId: "a", text: "", images: ["x.png"], seq: 1, at }]);
    expect(queued.queued[0]!.images).toEqual(["/api/images/x.png"]);
    const handed = applyEvents(queued, [{ kind: "user", messageId: "a", text: "", images: ["x.png"], seq: 2, at }]);
    expect(handed.items[0]).toMatchObject({ kind: "user", images: ["/api/images/x.png"] });
  });

  test("送るのに失敗すると、文と画像の両方が戻る", async () => {
    const back: unknown[] = [];
    let finish = () => {};
    const outbox = new Outbox({
      createId: () => "m",
      send: async () => {
        throw new Error("断られた");
      },
      isRetryable: () => false,
      isRecorded: () => false,
      wait: () => Promise.resolve(),
      onChange: () => {},
      onDrained: () => finish(),
      onFailed: (text, _reason, images) => back.push(text, images),
    });
    const done = new Promise<void>((resolve) => (finish = resolve));
    outbox.enqueue("", ["data:image/png;base64,AAAA"]);
    await done;
    expect(back).toEqual(["", ["data:image/png;base64,AAAA"]]);
  });

  test("戻す文が空なら、書きかけに空の行を足さない", () => {
    expect(joinDraft("", "書きかけ")).toBe("書きかけ");
  });
});
