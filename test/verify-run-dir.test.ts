import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CONFINED } from "../scripts/update/confine.ts";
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

  const refusedIn = (base: string, target: string, spec: (link: string) => string) => {
    const dir = mkdtempSync(join(base, "cos-verify-link-"));
    try {
      symlinkSync(target, join(dir, "link"));
      expect(runDirRefusal(spec(join(dir, "link")))).toContain("COS_VERIFY_RUN");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("外を指すリンクの後の .. は、文字の上で一時の置き場に見えても断る", () => {
    refusedIn(tmpdir(), "/usr/share", (link) => `${link}/../name`);
  });

  test("一時の置き場の中を指すリンクも断る", () => {
    refusedIn(tmpdir(), tmpdir(), (link) => link);
    refusedIn(tmpdir(), tmpdir(), (link) => join(link, "run"));
  });

  // 隔離の中では、一時の置き場の外に書けない。
  test.skipIf(process.env[CONFINED] === "1")("外に置いた、一時の置き場を指すリンクは断る", () => {
    const inside = mkdtempSync(join(tmpdir(), "cos-verify-target-"));
    try {
      refusedIn(resolve(import.meta.dir, "..", "node_modules"), inside, (link) => link);
    } finally {
      rmSync(inside, { recursive: true, force: true });
    }
  });
});
