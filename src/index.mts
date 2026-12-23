import { readFileSync } from "node:fs";

import {
  COMPLETE_COMMAND,
  completeOutput,
  wordsFromShell,
} from "./completion.mts";
import {
  COMMANDS,
  findCommand,
  harnessCommands,
  rootHelp,
  runCommand,
  type Command,
  type Context,
  type RunResult,
} from "./commands.mts";
import { configProblem, loadConfig } from "./config.mts";
import { CD_COMMAND } from "./folder-commands.mts";
import { SIGNER_COMMAND, runSigner } from "./signer.mts";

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

interface Harnesses {
  commands: Command[];
  /** Why weka.json can't be used, when it can't. */
  problem: string | undefined;
}

/** The harnesses that the weka.json for `cwd` offers. */
function findHarnesses(cwd: string, version: string): Harnesses {
  const loaded = loadConfig(cwd, version);
  return {
    commands: harnessCommands(
      loaded.status === "ok" ? loaded.config : undefined,
    ),
    problem: configProblem(loaded, version),
  };
}

function unknownCommand(name: string, harnesses: Harnesses): RunResult {
  const kind = name.startsWith("-") && name !== "-" ? "option" : "command";
  if (kind === "command" && harnesses.problem !== undefined) {
    // It may be a harness in the file.
    return { exitCode: 1, stdout: "", stderr: harnesses.problem };
  }
  return {
    exitCode: 1,
    stdout: "",
    stderr: `weka: unknown ${kind} '${name}'\n\n${rootHelp(harnesses.commands)}`,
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
  const cwd = options.cwd ?? process.cwd();
  const version = options.version ?? getVersion();

  if (first === undefined || first === "-h" || first === "--help") {
    return {
      exitCode: 0,
      stdout: rootHelp(findHarnesses(cwd, version).commands),
      stderr: "",
    };
  }

  if (first === COMPLETE_COMMAND) {
    return {
      exitCode: 0,
      stdout: completeOutput(
        rest,
        [...COMMANDS, ...findHarnesses(cwd, version).commands],
        cwd,
      ),
      stderr: "",
    };
  }

  if (first === SIGNER_COMMAND) {
    await runSigner(rest);
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  if (first === "-v" || first === "--version") {
    return {
      exitCode: 0,
      stdout: `${version}\n`,
      stderr: "",
    };
  }

  const shellFunction = first === CD_COMMAND;
  const name = shellFunction ? "cd" : first;
  let command = Object.hasOwn(Object.prototype, name)
    ? undefined
    : findCommand(name);
  if (command === undefined) {
    const harnesses = findHarnesses(cwd, version);
    command = harnesses.commands.find((harness) => harness.name === first);
    if (command === undefined) return unknownCommand(first, harnesses);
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
