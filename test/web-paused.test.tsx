import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RunNotice } from "../src/web/chat/RunFooter.tsx";
import { applyEvents, EMPTY_TIMELINE } from "../src/web/model/timeline.ts";
import type { LogEvent, PersistedBody } from "../src/shared/protocol.ts";

test("更新のために止めた返事は、送り直しを頼まず、自動で続くと出す", () => {
  const bodies: PersistedBody[] = [
    { kind: "user", text: "頼む", messageId: "m-1" },
    { kind: "run_finished", status: "aborted", paused: true, durationMs: 1 },
  ];
  const { items } = applyEvents(EMPTY_TIMELINE, bodies.map((body, i): LogEvent => ({ ...body, seq: i + 1, at: "2026-12-29T00:00:00.000Z" })));
  const run = items.find((item) => item.kind === "run")!;
  const shown = renderToStaticMarkup(<RunNotice run={run} />);
  expect(shown).toContain('data-paused="true"');
  expect(shown).toContain("自動で始まります");
  expect(shown).not.toContain("もう一度送信");
});
