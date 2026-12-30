import { fork, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { z } from "zod";

import { DIST_CLI, withStateDir } from "../e2e/helpers.mts";

const TIMEOUT_MS = 30_000;

export const KEYS = {
  enter: "\r",
  down: "\u001B[B",
  ctrlD: "\x04",
  ctrlC: "\u0003",
} as const;

/** What terminal-host.mts sends: some output, or the exit code. */
const MessageSchema = z.union([
  z.object({ data: z.string() }),
  z.object({ exitCode: z.number() }),
]);

const HOST = fileURLToPath(new URL("terminal-host.mts", import.meta.url));

const ESC = "\u001B";
const BEL = "\u0007";
/** A window title, which Windows sets. Node 22.18 only strips part of it. */
const TITLE = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");

export interface Terminal {
  /** Waits until `pattern` matches what was printed since the last match. */
  waitFor(pattern: RegExp): Promise<void>;
  type(keys: string): void;
  /** Waits for weka to exit, and gives its exit code and everything it printed, without escape codes. */
  exit(): Promise<{ status: number; output: string }>;
}

/** Runs the built CLI in a pseudo-terminal: ConPTY on Windows. */
export function openTerminal(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Terminal {
  const host = fork(HOST, [DIST_CLI, ...args], {
    cwd,
    env: { ...withStateDir(env), TERM: "xterm-256color" },
  });
  let raw = "";
  let seen = 0;
  let status: number | undefined;
  const watchers = new Set<() => void>();
  const notify = (): void => {
    for (const watcher of watchers) watcher();
  };
  host.on("message", (message) => {
    const parsed = MessageSchema.parse(message);
    if ("data" in parsed) raw += parsed.data;
    else status = parsed.exitCode;
    notify();
  });
  // Only without an exit code when the host itself failed.
  host.on("exit", () => {
    status ??= 1;
    notify();
  });
  const output = (): string => stripVTControlCharacters(raw.replace(TITLE, ""));

  /** Resolves once `ready` returns true, which is checked on each output and on exit. */
  const until = (what: string, ready: () => boolean): Promise<void> =>
    new Promise((resolve, reject) => {
      const finish = (error?: Error): void => {
        clearTimeout(timer);
        watchers.delete(check);
        if (error === undefined) resolve();
        else reject(error);
      };
      const check = (): void => {
        if (ready()) finish();
        else if (status !== undefined) {
          finish(new Error(`weka exited before ${what} in:\n${output()}`));
        }
      };
      const timer = setTimeout(() => {
        host.kill();
        finish(new Error(`timed out waiting for ${what} in:\n${output()}`));
      }, TIMEOUT_MS);
      watchers.add(check);
      check();
    });

  return {
    waitFor: (pattern) =>
      until(String(pattern), () => {
        const text = output();
        const match = pattern.exec(text.slice(seen));
        if (match === null) return false;
        seen += match.index + match[0].length;
        return true;
      }),
    type: (keys) => {
      host.send(keys);
    },
    async exit() {
      await until("weka to exit", () => status !== undefined);
      return { status: status ?? 1, output: output() };
    },
  };
}

/** Why inTerminal can't run here, or false when it can. For a test's `skip`. */
export const NO_TERMINAL =
  process.platform === "linux" ? false : "needs script from util-linux";

/** Runs a shell command in a terminal of its own, with util-linux's `script`. Its output has CRLF line endings. */
export function inTerminal(
  command: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
): { status: number | null; stdout: string } {
  const { input, ...rest } = options;
  const { status, stdout, error } = spawnSync(
    "script",
    ["-qec", command, "/dev/null"],
    {
      ...rest,
      encoding: "utf8",
      timeout: 120_000,
      ...(input === undefined
        ? { stdio: ["ignore", "pipe", "pipe"] }
        : { input }),
    },
  );
  if (error !== undefined) throw error;
  return { status, stdout };
}
