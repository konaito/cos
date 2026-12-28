import { appendFileSync, existsSync, renameSync, statSync } from "node:fs";

export class CappedLog {
  private size: number;

  constructor(
    readonly path: string,
    private readonly maxBytes: number,
  ) {
    this.size = existsSync(path) ? statSync(path).size : 0;
  }

  write(chunk: string | Uint8Array): void {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    if (this.size > 0 && this.size + bytes.byteLength > this.maxBytes) {
      renameSync(this.path, `${this.path}.1`);
      this.size = 0;
    }
    appendFileSync(this.path, bytes, { mode: 0o600 });
    this.size += bytes.byteLength;
  }

  line(text: string): void {
    this.write(`[${new Date().toISOString()}] ${text}\n`);
  }
}
