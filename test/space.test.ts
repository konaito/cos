import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAgentFile } from "../src/server/agents.ts";
import { loadConfig } from "../src/server/config.ts";
import { prepareSpace } from "../src/server/space.ts";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "cos-test-space-"));
  const source = join(root, "skills");
  for (const name of ["now-search", "other-skill"]) {
    mkdirSync(join(source, name), { recursive: true });
    writeFileSync(join(source, name, "SKILL.md"), `---\nname: ${name}\ndescription: x\n---\n`);
  }
  const config = loadConfig({ home: join(root, "home"), space: join(root, "home", "space") });
  const skillsDir = join(config.space, ".claude", "skills");
  return { config, source, skillsDir };
}

const agent = (name: string, skills: string) =>
  parseAgentFile(`---\nname: ${name}\ndescription: 試験用\n${skills}---\n\n本文\n`, `${name}.md`);

describe("prepareSpace", () => {
  test("bot が名指ししたスキルだけをつなぐ", () => {
    const { config, source, skillsDir } = setup();
    const links = prepareSpace(config, [agent("researcher", "skills:\n  - now-search\n")], [source]);
    expect(links).toEqual({ linked: ["now-search"], missing: [] });
    expect(readdirSync(skillsDir)).toEqual(["now-search"]);
    expect(readlinkSync(join(skillsDir, "now-search"))).toBe(join(source, "now-search"));
    expect(existsSync(join(config.space, "work"))).toBe(true);
  });

  test("名指しが消えたスキルは外す", () => {
    const { config, source, skillsDir } = setup();
    prepareSpace(config, [agent("researcher", "skills:\n  - now-search\n  - other-skill\n")], [source]);
    expect(readdirSync(skillsDir).sort()).toEqual(["now-search", "other-skill"]);
    prepareSpace(config, [agent("researcher", "skills:\n  - now-search\n")], [source]);
    expect(readdirSync(skillsDir)).toEqual(["now-search"]);
  });

  test("見つからないスキルと、置き場の外を指す名前はつながない", () => {
    const { config, source, skillsDir } = setup();
    const links = prepareSpace(config, [agent("researcher", 'skills:\n  - no-such-skill\n  - "../other-skill"\n')], [source]);
    expect(links.linked).toEqual([]);
    expect(links.missing.sort()).toEqual(["../other-skill", "no-such-skill"]);
    expect(readdirSync(skillsDir)).toEqual([]);
  });

  test("作業場所に元からある実体のスキルは消さない", () => {
    const { config, source, skillsDir } = setup();
    mkdirSync(join(skillsDir, "local-skill"), { recursive: true });
    prepareSpace(config, [agent("researcher", "")], [source]);
    expect(lstatSync(join(skillsDir, "local-skill")).isDirectory()).toBe(true);
  });
});
