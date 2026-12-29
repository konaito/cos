const HIDDEN = "[伏せた]";

const PATTERNS: [RegExp, string][] = [
  [/\b(proxy-authorization|authorization|x-api-key|api-key|set-cookie|cookie)(["']?\s*[:=]\s*)[^\r\n]*/gi, `$1$2${HIDDEN}`],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${HIDDEN}`],
  [/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_\w{20,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16})/g, HIDDEN],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, HIDDEN],
  [/\b(access_token|refresh_token|id_token|token|client_secret|secret|password|passwd|api[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"'&,;]+/gi, `$1$2${HIDDEN}`],
];

// URL は、ユーザー名、パス、クエリのどこにも秘密が入るので、ホストだけを残す。
const URL_PARTS = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s"'<>()（）/?#]+)([^\s"'<>()（）]*)/gi;

export function redact(text: string): string {
  const urls = text.replace(URL_PARTS, (_, scheme: string, authority: string, rest: string) => `${scheme}${authority.slice(authority.lastIndexOf("@") + 1)}${rest === "" || rest === "/" ? rest : `/${HIDDEN}`}`);
  return PATTERNS.reduce((done, [pattern, replacement]) => done.replace(pattern, replacement), urls);
}
