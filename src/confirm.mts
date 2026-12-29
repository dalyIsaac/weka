import { readSync } from "node:fs";

import type { Context } from "./commands.mts";
import { sleep } from "./exec.mts";

/** How long to wait before reading stdin again after it reports EAGAIN. */
const RETRY_MS = 10;

const STDIN = 0;

/** Reads one byte from stdin. Undefined when the input ends. Throws when it can't be read. */
function readByte(): number | undefined {
  const byte = Buffer.alloc(1);
  for (;;) {
    try {
      return readSync(STDIN, byte, 0, 1, null) === 0 ? undefined : byte[0];
    } catch (error) {
      const code =
        error instanceof Error && "code" in error ? error.code : undefined;
      // Windows reports the end of a closed pipe as EOF.
      if (code === "EOF") return undefined;
      if (code !== "EAGAIN") throw error;
    }
    sleep(RETRY_MS);
  }
}

/**
 * Reads one line from stdin, or what there is of it before the input ends.
 * Undefined when it ends before anything is typed, or can't be read.
 */
function readLine(): string | undefined {
  const bytes: number[] = [];
  try {
    let byte = readByte();
    while (byte !== undefined && byte !== 0x0a) {
      bytes.push(byte);
      byte = readByte();
    }
    if (byte === undefined && bytes.length === 0) return undefined;
  } catch {
    return undefined;
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Asks `question` on stderr and reads one line from stdin. Returns true for `y`
 * or `yes` and false for `n` or `no`, in any case. Any other line, an empty one
 * included, gives `fallback`. Without a line (EOF or a closed stdin), nobody
 * answered, so it returns false.
 */
function confirmFromStdin(question: string, fallback = false): boolean {
  process.stderr.write(`${question} ${fallback ? "[Y/n]" : "[y/N]"} `);
  const line = readLine();
  if (line === undefined) return false;
  const answer = line.trim().toLowerCase();
  if (fallback) return answer !== "n" && answer !== "no";
  return answer === "y" || answer === "yes";
}

type Asker = Pick<Context, "confirm" | "terminal">;

/**
 * Runs a prompt with a signal that Ctrl+D aborts, which cancels it. Without it,
 * the prompt's input closes and it never settles.
 */
export async function cancelOnCtrlD<T>(
  prompt: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const onKey = (_: unknown, key?: { ctrl?: boolean; name?: string }): void => {
    if (key?.ctrl === true && key.name === "d") controller.abort();
  };
  process.stdin.on("keypress", onKey);
  try {
    return await prompt(controller.signal);
  } finally {
    process.stdin.off("keypress", onKey);
  }
}

/** Whether to ask with radio buttons and checkboxes, instead of a line of text. */
function usesPrompts(context: Asker): boolean {
  return context.confirm === undefined && context.terminal === true;
}

/**
 * Asks a yes/no question, after printing `details`, which are whole lines. In a
 * terminal it shows radio buttons that start at `fallback`, and Ctrl+C or Ctrl+D
 * means no.
 */
export async function askYesNo(
  context: Asker,
  details: string,
  question: string,
  fallback = false,
): Promise<boolean> {
  if (!usesPrompts(context)) {
    return (context.confirm ?? confirmFromStdin)(
      `${details}${question}`,
      fallback,
    );
  }
  const { confirm } = await import("@clack/prompts");
  // Where the prompt goes too, so that nobody answers without seeing them.
  process.stdout.write(details);
  const answer = await cancelOnCtrlD((signal) =>
    confirm({ message: question, initialValue: fallback, signal }),
  );
  return answer === true;
}

export interface Extra<T extends string> {
  value: T;
  /** What to remove, for example `its branch`. */
  what: string;
  /** Whether it is removed when the user just presses Enter. */
  checked: boolean;
}

/**
 * Asks which of `extras` to remove as well. In a terminal it shows checkboxes.
 * Undefined when the user cancels.
 */
export async function askWhatElse<T extends string>(
  context: Asker,
  extras: readonly Extra<T>[],
): Promise<T[] | undefined> {
  if (extras.length === 0) return [];
  if (!usesPrompts(context)) {
    const ask = context.confirm ?? confirmFromStdin;
    return extras
      .filter(({ what, checked }) => ask(`Remove ${what}?`, checked))
      .map(({ value }) => value);
  }
  const { isCancel, multiselect } = await import("@clack/prompts");
  const chosen = await cancelOnCtrlD((signal) =>
    multiselect<string>({
      message: "What else should be removed?",
      options: extras.map(({ value, what }) => ({
        value,
        label: `${what.charAt(0).toUpperCase()}${what.slice(1)}`,
      })),
      initialValues: extras.filter((e) => e.checked).map((e) => e.value),
      required: false,
      signal,
    }),
  );
  if (isCancel(chosen)) return undefined;
  return extras.map((e) => e.value).filter((value) => chosen.includes(value));
}
