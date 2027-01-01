import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDirRefusal } from "../.claude/skills/verify-cos/scripts/lib/place.ts";

describe("verify-cos の置き場", () => {
  test("/tmp と $TMPDIR の下は、まだ無い置き場でも通る", () => {
    for (const base of ["/tmp", tmpdir()]) expect(runDirRefusal(join(base, `cos-verify-none-${process.pid}`, "run")), base).toBeUndefined();
  });

  test("外の置き場と、/tmp そのものは、理由を出して断る", () => {
    for (const runDir of ["/nonexistent-cos-verify/run", "/tmp", "/tmp-run"]) expect(runDirRefusal(runDir), runDir).toContain("COS_VERIFY_RUN");
  });

  test("一時の置き場から外を指すリンクは断る", () => {
    const dir = mkdtempSync(join(tmpdir(), "cos-verify-link-"));
    try {
      symlinkSync("/usr", join(dir, "out"));
      expect(runDirRefusal(join(dir, "out", "run"))).toContain("COS_VERIFY_RUN");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
