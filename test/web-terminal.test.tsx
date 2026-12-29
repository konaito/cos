import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TERMINAL } from "../src/server/replay.ts";
import { LimitBanner } from "../src/web/chat/LimitBanner.tsx";
import { RunMeta } from "../src/web/chat/RunFooter.tsx";
import type { RunItem } from "../src/web/model/timeline.ts";

// ターミナルで続けた分は、記録の値が "端末" のまま。画面では「ターミナル」と出す。
describe("ターミナルで続けた分の呼び方", () => {
  const run = (status: RunItem["status"]) => ({ kind: "run", status, profile: TERMINAL, parts: [] }) as unknown as RunItem;

  test("記録に保存する値は変えない", () => {
    expect(TERMINAL).toBe("端末");
  });

  test("返事の下には「ターミナル」と出す", () => {
    const html = renderToStaticMarkup(<RunMeta run={run("done")} />);
    expect(html).toContain("ターミナル");
    expect(html).not.toContain("端末");
  });

  test("利用上限の表示にも「ターミナル」と出す", () => {
    const html = renderToStaticMarkup(<LimitBanner serverLimit={undefined} run={run("usage_limit")} />);
    expect(html).toContain("（ターミナル）");
    expect(html).not.toContain("端末");
  });
});
