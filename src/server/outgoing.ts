export type Outgoing = { emails: string[]; files: string[]; text: string };

export const lines = (text: string) => text.split("\n").filter((line) => line !== "");

// push で remote に初めて出るコミットの、名義、ファイル名、文。
export async function outgoingOf(git: (args: string[]) => Promise<string>, remote: string, branches: string[], known: string[] = []): Promise<Outgoing> {
  const published = [remote, ...known].map((name) => `--remotes=${name}`);
  const log = (...args: string[]) => git(["log", "--no-ext-diff", "--no-textconv", ...args, ...branches, "--not", ...published, "--"]);
  const [emails, files, messages, patch] = await Promise.all([
    log("--format=%ae%n%ce"),
    log("--format=", "--name-only", "--diff-filter=d", "--cc"),
    log("--format=%an%n%B"),
    log("--format=", "-p", "--cc", "--text"),
  ]);
  const added = lines(patch).filter((line) => /^ *\+/.test(line)).join("\n");
  return { emails: [...new Set(lines(emails))], files: lines(files), text: `${branches.join("\n")}\n${messages}\n${added}` };
}
