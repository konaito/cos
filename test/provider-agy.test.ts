import { expect, test } from "bun:test";
import { builtinRuntimes, reasonAgainst, refusalOf } from "../src/server/providers.ts";

test("agy はどの相手でも選べず、落ちた確認の項目が理由で分かる", () => {
  for (const target of [undefined, "entrance", "research", "fenced", "open"] as const) {
    const reason = reasonAgainst("agy", builtinRuntimes(), target);
    expect(reason).toContain("許可をサーバーに聞かずに");
    expect(reason).toContain("docs/providers/agy.md");
    expect(refusalOf("agy", builtinRuntimes(), target)).toContain(reason!);
  }
});
