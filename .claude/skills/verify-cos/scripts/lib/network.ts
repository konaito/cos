import { sh } from "./process.ts";

export class NetworkWatch {
  private last = interfaces();
  private changes = 0;
  private readonly timer = setInterval(() => this.sample(), 400);

  private sample(): void {
    const now = interfaces();
    if (now !== this.last) this.changes++;
    this.last = now;
  }

  stop(): number {
    clearInterval(this.timer);
    this.sample();
    return this.changes;
  }
}

function interfaces(): string {
  return sh(["ifconfig", "-a"])
    .stdout.split("\n")
    .filter((line) => /^[a-z0-9]+: |^\s+inet6? /.test(line))
    .map((line) => line.trim().split(/\s+/).slice(0, 2).join(" "))
    .join("\n");
}
