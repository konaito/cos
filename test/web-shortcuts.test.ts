import { expect, test } from "bun:test";
import { commit, NO_RECENT, step, visit, type Recent } from "../src/web/lib/recent.ts";
import { runsOn, shortcutOf, type KeyInput } from "../src/web/lib/shortcuts.ts";

const key = (key: string, more: Partial<KeyInput> = {}): KeyInput => ({ key, keyCode: 0, isComposing: false, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...more });
const cmd = { metaKey: true };
const all = () => true;

test("Cmd のキーを操作にする", () => {
  expect(shortcutOf(key("o", cmd))).toEqual({ name: "new-conversation" });
  expect(shortcutOf(key("n", cmd))).toEqual({ name: "attention" });
  expect(shortcutOf(key("f", cmd))).toEqual({ name: "search" });
  expect(shortcutOf(key("s", cmd))).toEqual({ name: "toggle-sidebar" });
  expect(shortcutOf(key("d", cmd))).toEqual({ name: "ack" });
  expect(shortcutOf(key("1", cmd))).toEqual({ name: "open-nth", index: 0 });
  expect(shortcutOf(key("8", cmd))).toEqual({ name: "open-nth", index: 7 });
});

test("Ctrl+Tab と Ctrl+Shift+Tab は向きが逆", () => {
  expect(shortcutOf(key("Tab", { ctrlKey: true }))).toEqual({ name: "recent", direction: 1 });
  expect(shortcutOf(key("Tab", { ctrlKey: true, shiftKey: true }))).toEqual({ name: "recent", direction: -1 });
});

test("押しっぱなしでくり返すのは、会話をたどるときだけ", () => {
  expect(runsOn({ name: "ack" }, false)).toBe(true);
  expect(runsOn({ name: "ack" }, true)).toBe(false);
  expect(runsOn({ name: "toggle-sidebar" }, true)).toBe(false);
  expect(runsOn({ name: "recent", direction: 1 }, true)).toBe(true);
});

test("ほかの組み合わせと変換中は受けない", () => {
  for (const other of [key("9", cmd), key("0", cmd), key("b", cmd), key("Tab"), key("o"), key("o", { ctrlKey: true }), key("f", { ctrlKey: true }), key("o", { ...cmd, shiftKey: true }), key("o", { ...cmd, altKey: true })]) {
    expect(shortcutOf(other)).toBeUndefined();
  }
  expect(shortcutOf(key("o", { ...cmd, isComposing: true }))).toBeUndefined();
  expect(shortcutOf(key("o", { ...cmd, keyCode: 229 }))).toBeUndefined();
});

const opened = (...ids: string[]) => ids.reduce<Recent>(visit, NO_RECENT);

function walker(recent: Recent, current: string | undefined, alive: (id: string) => boolean = all) {
  return {
    tab(direction: 1 | -1 = 1) {
      const next = step(recent, current, direction, alive);
      recent = next.recent;
      if (next.to !== undefined) current = next.to;
      recent = visit(recent, current);
      return next.to;
    },
    release() {
      recent = commit(recent, current);
    },
  };
}

test("Ctrl を押したまま Tab で古いほうへたどり、離した時点の会話が先頭になる", () => {
  const walk = walker(opened("a", "b", "c"), "c");
  expect(walk.tab()).toBe("b");
  expect(walk.tab()).toBe("a");
  walk.release();
  expect(walk.tab()).toBe("c");
  walk.release();
  expect(walk.tab()).toBe("a");
});

test("Shift を足すと逆向きにたどる", () => {
  const walk = walker(opened("a", "b", "c"), "c");
  expect(walk.tab(-1)).toBe("a");
  expect(walk.tab(-1)).toBe("b");
  expect(walk.tab()).toBe("a");
});

test("一覧から消えた会話は飛ばし、残りが無ければ動かない", () => {
  expect(walker(opened("a", "b", "c"), "c", (id) => id !== "b").tab()).toBe("a");
  expect(walker(opened("a", "b"), "b", (id) => id === "b").tab()).toBeUndefined();
  expect(walker(NO_RECENT, undefined).tab()).toBeUndefined();
  expect(walker(opened("a"), "a").tab()).toBeUndefined();
});

test("会話を開いていない画面では、直前の会話へ行く。逆向きはいちばん古い会話へ行く", () => {
  expect(walker(opened("a", "b"), undefined).tab()).toBe("b");
  expect(walker(opened("a", "b"), undefined).tab(-1)).toBe("a");
});
