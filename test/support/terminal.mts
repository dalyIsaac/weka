import { chmodSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { spawn } from "node-pty";

import { DIST_CLI, withStateDir } from "../e2e/helpers.mts";

const TIMEOUT_MS = 30_000;

export const KEYS = {
  enter: "\r",
  down: "\u001B[B",
  ctrlC: "\u0003",
} as const;

/** node-pty 1.1.0 is published without the execute bit on the program it starts everything with on macOS. */
function fixSpawnHelper(): void {
  const root = dirname(
    createRequire(import.meta.url).resolve("node-pty/package.json"),
  );
  const helper = join(
    root,
    "prebuilds",
    `${process.platform}-${process.arch}`,
    "spawn-helper",
  );
  if (process.platform !== "win32" && existsSync(helper)) {
    chmodSync(helper, 0o755);
  }
}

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
  fixSpawnHelper();
  const child = spawn(process.execPath, [DIST_CLI, ...args], {
    cwd,
    cols: 200,
    rows: 50,
    env: { ...withStateDir(env), TERM: "xterm-256color" },
  });
  let raw = "";
  let seen = 0;
  let status: number | undefined;
  const watchers = new Set<() => void>();
  const notify = (): void => {
    for (const watcher of watchers) watcher();
  };
  child.onData((data) => {
    raw += data;
    notify();
  });
  child.onExit(({ exitCode }) => {
    status = exitCode;
    notify();
  });
  const output = (): string => stripVTControlCharacters(raw);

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
        child.kill();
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
    type: (keys) => child.write(keys),
    async exit() {
      await until("weka to exit", () => status !== undefined);
      return { status: status ?? 1, output: output() };
    },
  };
}
