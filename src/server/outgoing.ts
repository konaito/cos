export type Outgoing = { emails: string[]; files: string[]; text: string };

export const lines = (text: string) => text.split("\n").filter((line) => line !== "");

type Git = (args: string[]) => Promise<string>;

// 注記つきタグは git log に出ないので、指す先まで1段ずつ読む。
async function unwrap(git: Git, source: string) {
  let id = (await git(["rev-parse", "--verify", "--end-of-options", source])).trim();
  let type = (await git(["cat-file", "-t", id])).trim();
  const tags: string[] = [];
  while (type === "tag") {
    const raw = await git(["cat-file", "tag", id]);
    tags.push(raw);
    id = /^object (\w+)$/m.exec(raw)![1]!;
    type = /^type (\w+)$/m.exec(raw)![1]!;
  }
  return { tags, id, type };
}

// push で remote に初めて出るコミットとタグの、名義、ファイル名、文。have は remote に既にある物で、--not に渡す。
export async function outgoingOf(git: Git, have: string[], sources: string[]): Promise<Outgoing> {
  const commits: string[] = [];
  const emails: string[] = [];
  const files: string[] = [];
  const objects: string[] = [];
  for (const source of sources) {
    const { tags, id, type } = await unwrap(git, source);
    objects.push(...tags);
    emails.push(...tags.flatMap((tag) => /^tagger [^\n]*<([^>\n]*)>/m.exec(tag)?.[1] ?? []));
    if (type === "commit") commits.push(id);
    else if (type === "blob") objects.push(await git(["cat-file", "blob", id]));
    else {
      for (const entry of (await git(["ls-tree", "-r", "-z", id])).split("\0").filter(Boolean)) {
        const [meta = "", path = ""] = entry.split("\t");
        files.push(path);
        objects.push(path, await git(["cat-file", "-p", meta.split(" ")[2]!]));
      }
    }
  }
  // コミットが無いと、git log は HEAD を読む。
  if (commits.length > 0) {
    const log = (...args: string[]) => git(["log", "--no-ext-diff", "--no-textconv", ...args, ...commits, "--not", ...have, "--"]);
    const [authors, names, raw, patch] = await Promise.all([
      log("--format=%ae%n%ce"),
      log("--format=", "--name-only", "--diff-filter=d", "--cc"),
      // committer の名前や mergetag も含めて、コミットに書かれたまま読む。
      log("--format=raw"),
      log("--format=", "-p", "--cc", "--text"),
    ]);
    emails.push(...lines(authors));
    files.push(...lines(names));
    objects.push(raw, lines(patch).filter((line) => /^ *\+/.test(line)).join("\n"));
  }
  return { emails: [...new Set(emails)], files, text: [...sources, ...objects].join("\n") };
}
