const HIDDEN = "[伏せた]";

const PREFIXES = "sk-|gh[pousr]_|github_pat_|xox[abposr]-|AKIA|ASIA|eyJ";
export const SECRET_PREFIX = new RegExp(`(?<![A-Za-z0-9])(?:${PREFIXES})`);

// user:値@host は、scheme が無くても書かれる。// の後ろのパスワードは / を含んでよい。
const HOST = String.raw`(?=(?:[A-Za-z][\w-]*|\d{1,3}(?:\.\d{1,3}){3})(?![\w-]))`;
const USERINFO = [new RegExp(String.raw`(?<=\/\/)[^\s\/:"]*:(?!\d+\/)[^\s"@]{0,1024}@(?:[^\s\/"@]*@)*${HOST}`, "g"), new RegExp(String.raw`(?<![\w.%+:-])[\w.%+-]{0,128}:[^\s\/"'<>]{1,1024}@${HOST}`, "g")];

// パスの途中の " < > では切らない。後ろに区切りが来るものは、URL の外側の囲み。
const PATH = String.raw`(?:[^\s"<>（）、。]|["<>](?=[\w/%?=&#-]))*`;

// URL は、ユーザー名、パス、クエリのどこにも秘密が入るので、ホストだけを残す。
const URL_PARTS = new RegExp(String.raw`((?:(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:)?\/\/)([^\s"<>/?#（）]+)(${PATH})`, "gi");
const BARE_URL = new RegExp(String.raw`(?<![\w./-])((?:(?:[a-z0-9-]+\.)+[a-z]{2,}|localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?)([/?#]${PATH})`, "gi");
const AFTER_URL = /[)}'.,;:!?]*$/;
// code=401 と status=529 のような3桁までの数は、エラーの中身。
const QUERY = /([?&](?!(?:code|status)=\d{1,3}(?![\w/%+~=-]))[\w.%[\]-]+=)(?:(["'])(?!\[伏せた\])(?:(?!\2)[^\r\n])+(?:\2|(?![^\r\n]))|(?!\[伏せた\])[^\s"'&#<>（）、。]*[^\s"'&#<>（）、。)}.,;:!?])/g;

const PATTERNS: [RegExp, string][] = [
  [/(?<![A-Za-z0-9])(proxy-authorization|authorization|x-api-key|api-key|set-cookie|cookie)(["']?\s*[:=]\s*)[^\r\n]*/gi, `$1$2${HIDDEN}`],
  [/(?<![A-Za-z0-9])(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${HIDDEN}`],
  [new RegExp(String.raw`(?<![A-Za-z0-9])(?:(?:${PREFIXES.replace("|eyJ", "")})[\w-]{6,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)`, "g"), HIDDEN],
  [/(?<![\w-])(-u|--user)([ \t=]+["']?)[^\s"':]*:[^\s"']+/g, `$1$2${HIDDEN}`],
];

const NAMED = /(?<![\w.-])([\w.-]+)(?![\w.-])(\\*["'`]?\s*(?:=>|[!=]==?|:=|[:=]|%3[Dd])[ \t]*|(?=[ \t])(?<=(?<![\w.-])-[\w.-]+)[ \t]+(?!-))/g;
const VALUE = /(\\+["'`])((?:(?!\1)[^\r\n])+)|(["'`])((?:\\.|(?!\3)[^\\\r\n])+)|((?:[^\s"'`&,;（）、。]|[,;&](?!$|[\s"'`]|[\w.-]+[=:]))+)/y;
const SECRET_NAME = /(?:token|secret|password|passwd|passphrase|pwd|credential|signature|(?:api|access|secret|private|client|auth)key|^sig)(s?)$/;
const PASS_NAME = /(?:^|[_.-])pass(?:[_.-]?\d+)?$/i;
const NAME_TAIL = /(?:value|base64|b64|base|production|prod|staging|dev|test|old|new|v\d+|\d)$/;
const TOKENLIKE_VALUE = /(?:\\*["'`])?(?=[\w+/%=.-]{8})[A-Za-z_+/%=.-]{0,128}\d/y;
const BRACKETS = /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[{[]|[}\]]|[\r\n]/g;

function secretName(name: string) {
  if (PASS_NAME.test(name)) return { word: "pass", plural: false };
  let joined = name.slice(-64).toLowerCase().replace(/[^a-z0-9]/g, "");
  while (NAME_TAIL.test(joined)) joined = joined.replace(NAME_TAIL, "");
  const found = SECRET_NAME.exec(joined);
  return found ? { word: found[0], plural: found[1] === "s" } : undefined;
}

// 値が配列やオブジェクトのときは、対になる括弧の手前まで。閉じていなければ行末まで。
function bracketed(text: string, open: number): string {
  BRACKETS.lastIndex = open;
  let depth = 0;
  for (let found = BRACKETS.exec(text); found; found = BRACKETS.exec(text)) {
    const [token] = found;
    if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
    if (depth === 0 || token === "\n" || token === "\r") return text.slice(open + 1, found.index);
  }
  return text.slice(open + 1);
}

function hideNamed(text: string): string {
  let done = "";
  let from = 0;
  for (const found of text.matchAll(NAMED)) {
    const [all, name, delimiter] = found;
    const secret = secretName(name!);
    if (found.index < from || !secret) continue;
    const at = found.index + all.length;
    // thinking.signature: Field required や max_tokens: Field required の語は、秘密ではなくエラーの文。
    TOKENLIKE_VALUE.lastIndex = at;
    const mayBeProse = /^sig(nature)?$/.test(secret.word) || (secret.plural && !/["'`\\{[]/.test(text.charAt(at)));
    if (mayBeProse && !TOKENLIKE_VALUE.test(text)) continue;
    let start = at;
    let hidden: string;
    if ((text[at] === "{" || text[at] === "[") && !text.startsWith("[伏せた", at)) {
      start = at + 1;
      hidden = bracketed(text, at);
    } else {
      VALUE.lastIndex = at;
      const value = VALUE.exec(text);
      if (!value) continue;
      const [, escaped, inEscaped, quote, inQuote, bare] = value;
      start += (escaped ?? quote ?? "").length;
      hidden = bare?.replace(/[)}\].:!?]+$/, "") ?? inEscaped ?? inQuote!;
    }
    // max_tokens: 128000 のような数は量。
    const amount = secret.plural && /^[\d\s,]+$/.test(hidden);
    if (hidden === "" || hidden.startsWith("[伏せた") || amount || (delimiter!.trim() === "" && /^-\d/.test(hidden))) continue;
    done += text.slice(from, start) + HIDDEN;
    from = start + hidden.length;
  }
  return done + text.slice(from);
}

const hideTail = (rest: string) => {
  const after = AFTER_URL.exec(rest)![0];
  const path = rest.slice(0, rest.length - after.length);
  return `${path === "" || path === "/" ? path : `/${HIDDEN}`}${after}`;
};

export function redact(text: string): string {
  const urls = USERINFO.reduce((done, pattern) => done.replace(pattern, `${HIDDEN}@`), text)
    .replace(QUERY, (_, name: string, quote = "") => `${name}${quote}${HIDDEN}${quote}`)
    .replace(URL_PARTS, (_, scheme: string, authority: string, rest: string) => `${scheme}${authority.slice(authority.lastIndexOf("@") + 1)}${hideTail(rest)}`)
    .replace(BARE_URL, (_, host: string, rest: string) => `${host}${hideTail(rest)}`);
  return hideNamed(PATTERNS.reduce((done, [pattern, replacement]) => done.replace(pattern, replacement), urls));
}
