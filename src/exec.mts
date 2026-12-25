import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { lstatSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

import * as crossSpawn from "cross-spawn";

/** The outcome of running a program. `stdout` and `stderr` are trimmed, and empty when they weren't captured. */
export interface ExecResult {
  ok: boolean;
  /** The exit code, or undefined when the program didn't exit by itself. */
  status: number | undefined;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Kills the program after this long. No limit by default. */
  timeoutMs?: number;
  /** What the program reads from stdin, which is otherwise empty. Not with `inherit`. */
  input?: string | Buffer;
  /**
   * Where the program's output goes. `capture` (the default) returns both
   * streams. `progress` returns stdout and shows stderr live. `stream` shows
   * both live. Live output goes to weka's stderr, because weka's stdout is
   * reserved for its own result. `inherit` hands over weka's own stdin, stdout
   * and stderr, so the program gets the terminal or the pipes weka was given.
   */
  output?: "capture" | "progress" | "stream" | "inherit";
}

export type Exec = (
  command: string,
  args: readonly string[],
  options?: ExecOptions,
) => ExecResult;

const STDERR_FD = 2;

/** Far above what a captured command prints; Node's default is 1 MiB. */
const MAX_BUFFER = 64 * 1024 * 1024;

const STDIO = {
  capture: ["ignore", "pipe", "pipe"],
  progress: ["ignore", "pipe", STDERR_FD],
  stream: ["ignore", STDERR_FD, STDERR_FD],
  inherit: ["inherit", "inherit", "inherit"],
} as const;

/**
 * Whether Windows can run a path that statSync fails on. It fails with EACCES on
 * an app execution alias, such as the ones in %LOCALAPPDATA%\Microsoft\WindowsApps,
 * and lstatSync says that an alias is a symbolic link.
 */
function isAppAlias(path: string): boolean {
  if (process.platform !== "win32") return false;
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return isAppAlias(path);
  }
}

/**
 * What starts a program. cross-spawn is only for scripts such as `.cmd` files.
 * It calls statSync on the program first, which fails on an app execution alias.
 */
function spawnerFor(program: string) {
  return /\.(?:com|exe)$/i.test(program) ? { spawn, spawnSync } : crossSpawn;
}

/** An environment variable's value, whatever its case, as Windows treats names. */
function variable(env: NodeJS.ProcessEnv, name: string): string {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return (key === undefined ? undefined : env[key]) ?? "";
}

/** The file names that `command` can have on Windows, in the order that it tries them. */
function windowsNames(command: string, env: NodeJS.ProcessEnv): string[] {
  const extensions = (variable(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter((extension) => extension !== "");
  return [
    ...(/\.[^.]+$/.test(command) ? [command] : []),
    ...extensions.map((extension) => `${command}${extension}`),
  ];
}

/**
 * The full path of `command`, from PATH alone, or undefined when it isn't
 * there. Windows itself looks in the current folder first, so a
 * docker.cmd committed to a repository would run instead of the real one.
 * A command with a path in it is returned as it is.
 */
function findOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (/[\\/]/.test(command)) return command;
  const names =
    process.platform === "win32" ? windowsNames(command, env) : [command];
  return variable(env, "PATH")
    .split(delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
    .filter((dir) => isAbsolute(dir))
    .flatMap((dir) => names.map((name) => join(dir, name)))
    .find(isFile);
}

/**
 * The full path of the podman to run as `docker`, or undefined to run `docker`
 * itself. Only when `docker` isn't on PATH and `podman` is.
 */
export function podmanAsDocker(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return findOnPath("docker", env) === undefined
    ? findOnPath("podman", env)
    : undefined;
}

function findProgram(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const podman = command === "docker" ? podmanAsDocker(env) : undefined;
  if (podman !== undefined) return podman;
  return process.platform === "win32" ? findOnPath(command, env) : command;
}

let hideWindows = false;

/**
 * Stops programs from opening a window on Windows. A process without a console,
 * such as weka's background one, would otherwise open one for each program.
 */
export function hideProgramWindows(): void {
  hideWindows = true;
}

/** Starts a program with pipes for stdin and stdout, or returns undefined when it isn't on PATH. */
export function start(
  command: string,
  args: readonly string[],
): ChildProcess | undefined {
  const program = findProgram(command);
  return program === undefined
    ? undefined
    : spawnerFor(program).spawn(program, [...args], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
}

/**
 * Runs a program and waits for it, with no stdin unless `input` is given or `output` is `inherit`. cross-spawn quotes the
 * arguments for Windows `.cmd` shims such as code.cmd, which can't take
 * arguments with line breaks. On every platform only PATH is searched, never the
 * current folder. `docker` can run Podman (see podmanAsDocker).
 * Never throws: a failure to start the program, or
 * a timeout, is reported as `ok: false` with the error message in `stderr`.
 */
export const exec: Exec = (command, args, options = {}) => {
  try {
    const program = findProgram(command, options.env);
    if (program === undefined) {
      return {
        ok: false,
        status: undefined,
        stdout: "",
        stderr: `${command} isn't on PATH`,
      };
    }
    const [stdin, stdout, stderrTo] = STDIO[options.output ?? "capture"];
    const result = spawnerFor(program).spawnSync(program, [...args], {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs,
      input: options.input,
      stdio: [options.input === undefined ? stdin : "pipe", stdout, stderrTo],
      encoding: "utf8",
      maxBuffer: MAX_BUFFER,
      windowsHide: hideWindows,
    });
    const stderr = (result.stderr ?? "").trim();
    return {
      ok: result.status === 0 && result.error === undefined,
      status: result.status ?? undefined,
      stdout: (result.stdout ?? "").trim(),
      stderr:
        result.error === undefined
          ? stderr
          : [stderr, result.error.message].filter(Boolean).join("\n"),
    };
  } catch (error) {
    // Arguments that can't be passed on at all, such as ones with a NUL byte.
    return {
      ok: false,
      status: undefined,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
};

/**
 * Runs a command line through the platform's shell, with its output shown live
 * on weka's stderr. Only for commands the user wrote as shell text.
 */
export function execShell(
  command: string,
  options: Pick<ExecOptions, "cwd" | "env"> = {},
): ExecResult {
  const result = spawnSync(command, {
    cwd: options.cwd,
    env: options.env,
    shell: true,
    stdio: ["ignore", STDERR_FD, STDERR_FD],
  });
  return {
    ok: result.status === 0 && result.error === undefined,
    status: result.status ?? undefined,
    stdout: "",
    stderr: result.error?.message ?? "",
  };
}

/** Blocks this process, as `exec` does. */
export function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
