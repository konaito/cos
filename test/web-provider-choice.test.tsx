import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ModelChoice, ProviderInfo } from "../src/shared/protocol.ts";
import { ChoiceSelects } from "../src/web/chat/ChoiceSelects.tsx";

const cam: ProviderInfo = { id: "cam", label: "cam", available: true, models: [] };
const codex: ProviderInfo = { id: "codex", label: "Codex", available: true, models: [], fallback: { label: "M1", efforts: ["ultra"] }, note: "注意の文" };
const shown = (providers: ProviderInfo[], choice: ModelChoice, refusals?: Record<string, string>) =>
  renderToStaticMarkup(<ChoiceSelects who="CoS" providers={providers} fallback={{ label: "sonnet", efforts: ["low"] }} choice={choice} refusals={refusals} onChoose={() => {}} />);

describe("プロバイダーの状態の表示", () => {
  test.each([
    ["missing", "コマンドが見つかりません"],
    ["logged_out", "ログインが切れています"],
    ["usage_limit", "利用上限に達しています"],
  ] as const)("使えない理由を種類ごとに出す: %s", (kind, label) => {
    const html = shown([cam, { ...codex, trouble: { kind, message: "詳しい理由" } }], { provider: "codex" });
    expect(html).toContain(`data-kind="${kind}"`);
    expect(html).toContain(`${label}。詳しい理由`);
  });

  test("モデルの既定と effort の段階は、そのプロバイダーの物を出し、注意を添える", () => {
    const html = shown([cam, codex], { provider: "codex" });
    expect(html).toContain("既定（M1）");
    expect(html).toContain("effort ultra");
    expect(html).not.toContain("effort low");
    expect(html).toContain("注意の文");
  });

  test("この相手で使えないプロバイダーは、選べないと示し、控えに残っていれば理由を出す", () => {
    const html = shown([cam, codex], { provider: "codex" }, { codex: "道具を絞れません" });
    expect(html).toContain("この相手では使えません");
    expect(html).toContain("この選択では動きません。道具を絞れません");
    expect(html).not.toContain("model-select");
  });
});
