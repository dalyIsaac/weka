import { readSync } from "node:fs";

/** How long to wait before reading stdin again after it reports EAGAIN. */
const RETRY_MS = 10;

const STDIN = 0;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Asks `question` on stderr and reads one line from stdin. Returns true only
 * for `y` or `yes`, in any case. Without input (EOF or a closed stdin), it returns false.
 */
export function confirmFromStdin(question: string): boolean {
  process.stderr.write(`${question} [y/N] `);

  const bytes: number[] = [];
  const byte = Buffer.alloc(1);
  for (;;) {
    let count: number;
    try {
      count = readSync(STDIN, byte, 0, 1, null);
    } catch (error) {
      const code =
        error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "EAGAIN") {
        sleep(RETRY_MS);
        continue;
      }
      // Windows reports the end of a closed pipe as EOF.
      if (code === "EOF") break;
      return false;
    }
    if (count === 0 || byte[0] === 0x0a) break;
    bytes.push(byte[0] ?? 0);
  }

  const answer = Buffer.from(bytes).toString("utf8").trim().toLowerCase();
  return answer === "y" || answer === "yes";
}
