import { describe, expect, test } from "bun:test";
import { DRAFT_TTL_MS, Drafts, type DraftStorage } from "../src/web/model/drafts.ts";

function memory() {
  const items = new Map<string, string>();
  const storage: DraftStorage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
    key: (index) => [...items.keys()][index] ?? null,
    get length() {
      return items.size;
    },
  };
  return { items, storage };
}

const fail = () => {
  throw new Error("使えない");
};

describe("入力の下書き", () => {
  test("会話ごとに分けて残し、新しい会話の画面の分も混ざらない", () => {
    const { storage } = memory();
    const drafts = new Drafts(storage);
    drafts.write("", "新しい会話の分");
    drafts.write("c-1", "1つ目");
    drafts.write("c-2", "2つ目\n改行つき");
    const reloaded = new Drafts(storage);
    expect([reloaded.read(""), reloaded.read("c-1"), reloaded.read("c-2"), reloaded.read("c-3")]).toEqual(["新しい会話の分", "1つ目", "2つ目\n改行つき", ""]);
  });

  test("空にすると消える", () => {
    const { items, storage } = memory();
    const drafts = new Drafts(storage);
    drafts.write("c-1", "書きかけ");
    drafts.write("c-1", "");
    expect(drafts.read("c-1")).toBe("");
    expect(items.size).toBe(0);
  });

  test("最後に書き換えてから期限が過ぎた下書きは、読めず、掃除で消える", () => {
    let now = 0;
    const { items, storage } = memory();
    const drafts = new Drafts(storage, () => now);
    drafts.write("old", "古い");
    now = 1000;
    drafts.write("new", "新しい");
    now = DRAFT_TTL_MS - 1;
    expect(drafts.read("old")).toBe("古い");
    now = DRAFT_TTL_MS;
    expect(drafts.read("old")).toBe("");
    drafts.prune();
    expect([...items.keys()]).toEqual(["cos.draft:new"]);
  });

  test("壊れた値は空として扱い、掃除で消す。ほかの項目には触らない", () => {
    const { items, storage } = memory();
    items.set("cos.draft:a", "{");
    items.set("cos.draft:b", "null");
    items.set("cos.draft:c", JSON.stringify({ text: 1, savedAt: 0 }));
    items.set("other", "{");
    const drafts = new Drafts(storage);
    expect(["a", "b", "c"].map((place) => drafts.read(place))).toEqual(["", "", ""]);
    drafts.prune();
    expect([...items.keys()]).toEqual(["other"]);
  });

  test("容量を超えて書けないときは画面の中に残し、古い内容は出さない", () => {
    const { items, storage } = memory();
    let full = false;
    const drafts = new Drafts({ ...storage, setItem: (key, value) => (full ? fail() : storage.setItem(key, value)) });
    drafts.write("c-1", "前の文");
    full = true;
    drafts.write("c-1", "長い文");
    expect(drafts.read("c-1")).toBe("長い文");
    expect(items.size).toBe(0);
    full = false;
    drafts.write("c-1", "また書けた");
    expect(new Drafts(storage).read("c-1")).toBe("また書けた");
  });

  test("保存領域が無いときや、どの操作も投げるときも使える", () => {
    const broken: DraftStorage = {
      getItem: fail,
      setItem: fail,
      removeItem: fail,
      key: fail,
      get length(): number {
        return fail();
      },
    };
    for (const storage of [undefined, broken]) {
      let now = 0;
      const drafts = new Drafts(storage, () => now);
      drafts.write("c-1", "書きかけ");
      drafts.prune();
      expect(drafts.read("c-1")).toBe("書きかけ");
      now = DRAFT_TTL_MS;
      drafts.prune();
      expect(drafts.read("c-1")).toBe("");
      drafts.write("c-1", "");
    }
  });
});
