import { readFileSync } from "node:fs";

import {
  COMPLETE_COMMAND,
  completeOutput,
  wordsFromShell,
} from "./completion.mts";
import {
  COMMANDS,
  findCommand,
  rootHelp,
  runCommand,
  type Context,
  type RunResult,
} from "./commands.mts";
import { CD_COMMAND } from "./folder-commands.mts";

export type { RunResult } from "./commands.mts";

export function getVersion(): string {
  const pkgUrl = new URL("../package.json", import.meta.url);
  const pkg: unknown = JSON.parse(readFileSync(pkgUrl, "utf8"));
  if (
    typeof pkg !== "object" ||
    pkg === null ||
    !("version" in pkg) ||
    typeof pkg.version !== "string"
  ) {
    throw new Error("package.json has no version");
  }
  return pkg.version;
}

export interface RunOptions {
  /** The directory commands run in. Defaults to the current directory. */
  cwd?: string;
  /** The running weka version. Defaults to this package's version. */
  version?: string;
  /** Use ANSI colours. Defaults to true on a terminal, unless NO_COLOR is set. */
  color?: boolean;
}

function unknownCommand(name: string): RunResult {
  const kind = name.startsWith("-") && name !== "-" ? "option" : "command";
  return {
    exitCode: 1,
    stdout: "",
    stderr: `weka: unknown ${kind} '${name}'\n\n${rootHelp()}`,
  };
}

/** Where and how a command runs. */
function contextFor(options: RunOptions, shellFunction: boolean): Context {
  return {
    cwd: options.cwd ?? process.cwd(),
    version: options.version ?? getVersion(),
    color:
      options.color ??
      (process.stdout.isTTY && process.env["NO_COLOR"] === undefined),
    shellFunction,
    // Prompts are written to stdout, and plain questions to stderr.
    interactive:
      process.stdin.isTTY && (process.stdout.isTTY || process.stderr.isTTY),
    terminal: process.stdin.isTTY && process.stdout.isTTY,
  };
}

export async function run(
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  const [first, ...rest] = args;

  if (first === undefined || first === "-h" || first === "--help") {
    return { exitCode: 0, stdout: rootHelp(), stderr: "" };
  }

  if (first === COMPLETE_COMMAND) {
    return {
      exitCode: 0,
      stdout: completeOutput(rest, COMMANDS, options.cwd),
      stderr: "",
    };
  }

  if (first === "-v" || first === "--version") {
    return {
      exitCode: 0,
      stdout: `${options.version ?? getVersion()}\n`,
      stderr: "",
    };
  }

  const shellFunction = first === CD_COMMAND;
  const name = shellFunction ? "cd" : first;
  const command = Object.hasOwn(Object.prototype, name)
    ? undefined
    : findCommand(name);
  if (command === undefined) {
    return unknownCommand(first);
  }

  const { words, encode } = shellFunction
    ? wordsFromShell(rest)
    : { words: rest, encode: (text: string) => text };
  const result = await runCommand(
    command,
    words,
    contextFor(options, shellFunction),
  );
  return { ...result, stdout: encode(result.stdout) };
}
