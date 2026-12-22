import { readSync } from "node:fs";

/** How long to wait before reading stdin again after it reports EAGAIN. */
const RETRY_MS = 10;

const STDIN = 0;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Reads one line from stdin, or what there is of it before the input ends. */
function readLine(): string {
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
      return "";
    }
    if (count === 0 || byte[0] === 0x0a) break;
    bytes.push(byte[0] ?? 0);
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Asks `question` on stderr and reads one line from stdin. Returns true for `y`
 * or `yes` and false for `n` or `no`, in any case. Anything else, including no
 * input (EOF or a closed stdin), gives `fallback`.
 */
export function confirmFromStdin(question: string, fallback = false): boolean {
  process.stderr.write(`${question} ${fallback ? "[Y/n]" : "[y/N]"} `);
  const answer = readLine().trim().toLowerCase();
  if (fallback) return answer !== "n" && answer !== "no";
  return answer === "y" || answer === "yes";
}
