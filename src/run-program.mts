import { existsSync } from "node:fs";
import { constants } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import { spawn } from "cross-spawn";

import { findRepoRoot } from "./config.mts";
import { ExecError, WekaError } from "./weka-error.mts";

import type { ChildProcess } from "node:child_process";

export interface ExecOptions {
  /** The folder to run in. Defaults to the worktree's root, or outside a repository to the current folder. */
  cwd?: string;
  /** Environment variables to add. One that is undefined is removed. */
  env?: Readonly<Record<string, string | undefined>>;
}

/** The programs that are running now. */
const running = new Set<ChildProcess>();
/** The signal that this process got while programs were running. */
let received: NodeJS.Signals | undefined;

/** Ctrl+C in a terminal reaches the programs too, so this process only has to wait for them. */
function onInterrupt(signal: NodeJS.Signals): void {
  received = signal;
}

/** Other signals reach only this process. */
function onTerminate(signal: NodeJS.Signals): void {
  received = signal;
  for (const child of running) child.kill(signal);
}

function started(child: ChildProcess): void {
  if (running.size === 0) {
    received = undefined;
    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onTerminate);
    process.on("SIGHUP", onTerminate);
  }
  running.add(child);
}

function finished(child: ChildProcess): void {
  if (!running.delete(child) || running.size > 0) return;
  process.off("SIGINT", onInterrupt);
  process.off("SIGTERM", onTerminate);
  process.off("SIGHUP", onTerminate);
}

/** The node_modules/.bin folders from `from` up to `root`, nearest first. */
function binFolders(from: string, root: string): string[] {
  const folders: string[] = [];
  for (let dir = from; ; dir = dirname(dir)) {
    folders.push(join(dir, "node_modules", ".bin"));
    if (dir === root || dirname(dir) === dir) return folders;
  }
}

function environment(
  cwd: string,
  added: ExecOptions["env"],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...added };
  // Windows can call it Path.
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  const path = key === undefined ? undefined : env[key];
  env[key ?? "PATH"] = [
    ...binFolders(cwd, findRepoRoot(cwd) ?? cwd),
    ...(path === undefined ? [] : [path]),
  ].join(delimiter);
  return env;
}

/** Why a program couldn't start. Node.js gives ENOENT for the program and for the folder. */
function startProblem(error: unknown, cwd: string): string {
  if (!(error instanceof Error)) return String(error);
  if (!("code" in error) || error.code !== "ENOENT") return error.message;
  return existsSync(cwd)
    ? "it isn't installed in node_modules or on PATH"
    : `there is no folder ${cwd}`;
}

/**
 * Runs a program with this process's own terminal, and waits until it ends.
 * Like an npm script, it runs in the worktree's root and finds the programs of
 * the packages that are installed there. The arguments are passed on as they
 * are, without a shell. Throws an ExecError when the program fails or is
 * interrupted, and a WekaError when it can't start.
 */
export function exec(
  program: string,
  args: readonly string[] = [],
  options: ExecOptions = {},
): Promise<void> {
  const cwd = resolve(options.cwd ?? findRepoRoot(process.cwd()) ?? ".");
  return new Promise((done, fail) => {
    const cannotStart = (error: unknown): void => {
      fail(new WekaError(`can't run ${program}: ${startProblem(error, cwd)}`));
    };
    let child: ChildProcess;
    try {
      child = spawn(program, [...args], {
        cwd,
        env: environment(cwd, options.env),
        stdio: "inherit",
      });
    } catch (error) {
      // Arguments that can't be passed on at all, such as ones with a NUL byte.
      cannotStart(error);
      return;
    }
    started(child);
    child.on("error", (error) => {
      finished(child);
      cannotStart(error);
    });
    child.on("close", (code, ownSignal) => {
      finished(child);
      // As in a shell, a program that handles Ctrl+C itself and exits with 0 has
      // succeeded. After the other signals, nothing else should run.
      const succeeded =
        code === 0 && (received === undefined || received === "SIGINT");
      if (succeeded) {
        done();
        return;
      }
      const signal = ownSignal ?? received;
      const fallback =
        signal === undefined ? 1 : 128 + constants.signals[signal];
      fail(new ExecError(program, code || fallback, signal));
    });
  });
}
