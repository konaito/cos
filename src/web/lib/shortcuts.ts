export type Shortcut =
  | { name: "new-conversation" }
  | { name: "attention" }
  | { name: "search" }
  | { name: "toggle-sidebar" }
  | { name: "ack" }
  | { name: "open-nth"; index: number }
  | { name: "recent"; direction: 1 | -1 };

export type KeyInput = Pick<KeyboardEvent, "key" | "keyCode" | "isComposing" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

const COMMANDS: Record<string, Shortcut> = {
  o: { name: "new-conversation" },
  n: { name: "attention" },
  f: { name: "search" },
  s: { name: "toggle-sidebar" },
  d: { name: "ack" },
};

// 229 は、WebKit が変換を確定するキーに isComposing を立てないことがあるため。
export function shortcutOf(event: KeyInput): Shortcut | undefined {
  if (event.isComposing || event.keyCode === 229 || event.altKey) return undefined;
  if (event.ctrlKey && !event.metaKey && event.key === "Tab") return { name: "recent", direction: event.shiftKey ? -1 : 1 };
  if (!event.metaKey || event.ctrlKey || event.shiftKey) return undefined;
  if (/^[1-8]$/.test(event.key)) return { name: "open-nth", index: Number(event.key) - 1 };
  return COMMANDS[event.key.toLowerCase()];
}

// 押しっぱなしでくり返すのは、会話をたどるときだけ。取り消せない「対応済みにする」が次の会話まで続かないようにする。
export const runsOn = (shortcut: Shortcut, repeat: boolean) => !repeat || shortcut.name === "recent";
