import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Real = { git: string; gh: string };

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
const SOURCE = join(import.meta.dir, "client.ts");

// 組み込みは別名で上書きできないので、送る下位コマンドのほかは bun を起こさずに本物へ渡す。
const SENDS = new Set(["push", "send-pack", "http-push"]);

// 読むだけの gh は、負荷が高くても確認役の影響を受けないように、sh の中で本物へ渡す。
const GH_READS: [groups: string, verbs: string][] = [
  ["auth|config|completion|help|version|--version|status|search|browse|attestation|extension", "*"],
  ["pr", "view|list|status|checks|diff|checkout"],
  ["issue", "view|list|status"],
  ["repo", "view|list|clone|set-default"],
  ["run", "view|list|watch|download"],
  ["release", "view|list|download"],
  ["workflow|ruleset", "view|list|check"],
  ["label|secret|cache|org|ssh-key|gpg-key", "list"],
  ["variable", "list|get"],
  ["gist", "view|list|clone"],
  ["project", "view|list|item-list|field-list"],
  ["alias", "list"],
];

// bun は起動のときに作業ディレクトリとその親の一覧を読む。項目の多い一時ディレクトリでは何分も待つので、/ から起こして client の中で戻る。
const gate = (tool: "git" | "gh", real: string, port: number, client: string) =>
  `( here=$PWD; cd / && COS_GUARD_CWD=$here exec ${quoted(process.execPath)} --config=/dev/null --no-env-file ${quoted(client)} ${port} ${tool} ${quoted(real)} "$@" )`;

function gitShim(real: string, port: number, client: string, builtins: string[]): string {
  return `#!/bin/sh
sub=
skip=
for word in "$@"; do
  if [ -n "$skip" ]; then skip=; continue; fi
  case $word in
    -C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix|--attr-source) skip=1 ;;
    --version|--exec-path|--html-path|--man-path|--info-path|--help|-h|-v) exec ${quoted(real)} "$@" ;;
    -*) ;;
    *) sub=$word; break ;;
  esac
done
case $sub in
  ''|${builtins.filter((name) => !SENDS.has(name)).join("|")}) exec ${quoted(real)} "$@" ;;
  send-pack) case " $* " in *" --stateless-rpc "*) exec ${quoted(real)} "$@" ;; esac ;;
esac
${gate("git", real, port, client)} || exit $?
exec ${quoted(real)} "$@"
`;
}

// 標準入力の中身も調べるので、読んだら戻せるように一時ファイルに写して、すぐ名前を消す。
function ghShim(real: string, port: number, client: string): string {
  return `#!/bin/sh
case $1 in
${GH_READS.map(([groups, verbs]) =>
  verbs === "*" ? `  ${groups}) exec ${quoted(real)} "$@" ;;` : `  ${groups}) case $2 in ${verbs}) exec ${quoted(real)} "$@" ;; esac ;;`,
).join("\n")}
  api)
    plain=1
    for word in "$@"; do
      case $word in
        -X*|--method*|-f*|-F*|--field*|--raw-field*|--input*|graphql|-[a-zA-Z]*[XfF]*) plain= ;;
      esac
    done
    [ -n "$plain" ] && exec ${quoted(real)} "$@" ;;
esac
stdin=
previous=
for word in "$@"; do
  case $word in
    -) case $previous in --body-file|--notes-file|--input|-F|-[a-zA-Z]*F) stdin=1 ;; esac ;;
    *=-|*=@-|-F-) stdin=1 ;;
    gist) [ -t 0 ] || stdin=1 ;;
  esac
  previous=$word
done
if [ -n "$stdin" ]; then
  copy=$(mktemp "\${TMPDIR:-/tmp}/cos-guard.XXXXXX") || exit 1
  cat > "$copy"
  exec 3< "$copy" 4< "$copy"
  rm -f "$copy"
  ${gate("gh", real, port, client)} <&3 || exit $?
  exec ${quoted(real)} "$@" <&4
fi
${gate("gh", real, port, client)} || exit $?
exec ${quoted(real)} "$@"
`;
}

const ZDOT_FILES = [".zshenv", ".zprofile", ".zshrc", ".zlogin"];

// 持ち主の設定は元の ZDOTDIR のまま読ませる。ログインシェルは PATH を並べ直すので、読んだ後に確認役を先頭へ戻す。
function zdotfile(name: string, bin: string, zdot: string): string {
  return `ZDOTDIR=\${COS_GUARD_ZDOTDIR:-$HOME}
[ -f "$ZDOTDIR/${name}" ] && . "$ZDOTDIR/${name}"
export COS_GUARD_ZDOTDIR=$ZDOTDIR
export ZDOTDIR=${quoted(zdot)}
path=(${quoted(bin)} \${path:#${quoted(bin)}})
`;
}

// 動いている bot が読んでいる最中でも壊れないように、別の名前に書いてから替える。
function replace(path: string, text: string, mode = 0o644): void {
  const draft = `${path}.${crypto.randomUUID()}`;
  writeFileSync(draft, text, { mode });
  chmodSync(draft, mode);
  renameSync(draft, path);
}

const output = (cmd: string[]) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(cmd, { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" });
  if (exitCode !== 0) throw new Error(`${cmd.join(" ")} が失敗しました: ${stderr.toString().trim()}`);
  return stdout.toString().trim();
};

export const guardDir = (home: string) => join(home, "execguard");

export function installGuard(dir: string, real: Real, port: number): Record<string, string> {
  const bin = join(dir, "bin");
  const zdot = join(dir, "zdot");
  const core = join(dir, "git-core");
  for (const path of [bin, zdot, core]) mkdirSync(path, { recursive: true });
  // 包みの中の bot はリポジトリを読めないので、client は1ファイルにまとめて置き場に書き出す。
  const client = join(dir, "client.js");
  const draft = `${client}.${crypto.randomUUID()}.js`;
  const built = Bun.spawnSync([process.execPath, "build", SOURCE, "--target=bun", `--outfile=${draft}`], { stdout: "ignore", stderr: "pipe" });
  if (built.exitCode !== 0) throw new Error(`確認役の client を作れません: ${built.stderr.toString()}`);
  renameSync(draft, client);

  const builtins = output([real.git, "--list-cmds=main"]).split("\n");
  replace(join(bin, "git"), gitShim(real.git, port, client, builtins), 0o755);
  replace(join(bin, "gh"), ghShim(real.gh, port, client), 0o755);
  for (const name of ZDOT_FILES) replace(join(zdot, name), zdotfile(name, bin, zdot));

  // git は別名と hook の中で GIT_EXEC_PATH を PATH の先頭に足すので、そこの git も確認役にする。
  const source = output([real.git, "--exec-path"]);
  const names = new Set(readdirSync(source));
  for (const name of readdirSync(core)) if (!names.has(name)) rmSync(join(core, name), { force: true });
  for (const name of names) {
    const link = join(core, `${name}.${crypto.randomUUID()}`);
    symlinkSync(name === "git" ? join(bin, "git") : join(source, name), link);
    renameSync(link, join(core, name));
  }
  return { ZDOTDIR: zdot, GIT_EXEC_PATH: core, COS_GUARD_BIN: bin };
}

// CoS の bot の中で立てたサーバーは、外の確認役を引き継いでいる。
export function unguarded(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const { COS_GUARD_BIN: bin, COS_GUARD_ZDOTDIR: original, ...rest } = env;
  if (!bin) return env;
  delete rest.GIT_EXEC_PATH;
  delete rest.ZDOTDIR;
  if (original && original !== rest.HOME) rest.ZDOTDIR = original;
  rest.PATH = (rest.PATH ?? "").split(":").filter((path) => path !== bin).join(":");
  return rest;
}

export function guardedEnv(env: Record<string, string>, guard: Record<string, string>): Record<string, string> {
  const plain = unguarded(env) as Record<string, string>;
  return {
    ...plain,
    ...guard,
    ...(plain.ZDOTDIR && { COS_GUARD_ZDOTDIR: plain.ZDOTDIR }),
    PATH: `${guard.COS_GUARD_BIN}:${plain.PATH ?? ""}`,
  };
}
