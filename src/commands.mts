import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONFIG_FILE,
  LOCAL_SCHEMA_DIR,
  LOCAL_SCHEMA_PATH,
  findRepoRoot,
  loadConfig,
  configProblem,
  type Config,
} from "./config.mts";
import {
  asksForHelp,
  commandList,
  optionsHelp,
  parseArguments,
  usageOf,
  type ParsedArguments,
  type Syntax,
} from "./command-line.mts";
import { SHELLS, completionCommand } from "./completion-scripts.mts";
import { downWorktree, envWorktree } from "./container-commands.mts";
import { addGitAttribute, associateJsonc } from "./editor.mts";
import { resolveHarnesses } from "./harnesses.mts";
import { cdCommand, pathCommand } from "./folder-commands.mts";
import { logo } from "./logo.mts";
import { askForMissing, type Prompter } from "./missing.mts";
import { installSchema } from "./schema.mts";
import {
  codeCommand,
  execWorktree,
  runHarness,
  upCommand,
  shellCommand,
} from "./session-commands.mts";
import { primaryCloneRoot, setup } from "./setup.mts";
import { DEFAULT_INTERVAL_MINUTES, checkPrimaryClone } from "./update.mts";
import {
  lsWorktrees,
  newWorktree,
  pruneWorktrees,
  removeWorktreeCommand,
} from "./worktree-commands.mts";

import type { Entry } from "./worktrees.mts";

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface Context {
  cwd: string;
  version: string;
  /** Whether output may use ANSI colours. */
  color: boolean;
  /**
   * Asks a yes/no question before a destructive step. Defaults to prompts in a terminal, or else to reading stdin.
   * An answer that is neither gives `fallback`, which is false by default. No answer at all is a no.
   */
  confirm?: (question: string, fallback?: boolean) => boolean;
  /** Whether a person can answer, so that optional questions are worth asking. */
  interactive?: boolean;
  /** Whether weka's shell function runs the command, and changes to the folder that `weka cd` prints. */
  shellFunction?: boolean;
  /** Whether stdin and stdout are both terminals, so that weka can show prompts. */
  terminal?: boolean;
  /** Asks for arguments that were left out. Defaults to prompts in the terminal. */
  prompter?: Prompter;
  /** Finds the user's PowerShell profiles. Tests set it, so they never edit the real ones. */
  powerShellProfiles?: () => string[];
}

export interface Parsed extends ParsedArguments {
  /** The worktree chosen in a prompt. Its name is in `positionals` too, but another worktree's folder can have that name. */
  worktree?: Entry;
}

export interface Command extends Syntax {
  /** Whether the command refreshes the schema copy before doing anything. */
  refreshesSchema: boolean;
  /**
   * What tab completion offers for the argument: `branches` without a worktree,
   * the `other-worktrees` than the current one, or fixed choices. By default a
   * `<branch or name>` gets every worktree, and anything else gets nothing.
   */
  candidates?: "branches" | "other-worktrees" | readonly string[];
  /** What the command uses without a `<branch or name>`, so that weka never asks for one. By default, the worktree or primary clone you are in. */
  defaultsTo?: string;
  /** Whether the command works without a valid weka.json, and never updates the primary clone. */
  standalone?: boolean;
  handler: (parsed: Parsed, context: Context) => RunResult | Promise<RunResult>;
}

/** The folder of the running weka package, with symlinks such as npm link's resolved. */
const INSTALL_DIR = fileURLToPath(new URL("..", import.meta.url)).replace(
  /[\\/]$/,
  "",
);

/** An optional argument: the command defaults to where you are (see `defaultsTo`), or to that. */
const BRANCH = "[<branch or name>]";
/** A required argument, for commands with no default. */
const REQUIRED_BRANCH = "<branch or name>";

/** How `up`, `shell` and `code` recreate a dev container. */
const REBUILD =
  "Recreate the container and update its base image, even if nothing changed";
const YES = "Recreate a running container without asking first";

export const COMMANDS: readonly Command[] = [
  {
    name: "init",
    aliases: [],
    args: "",
    summary: `Create ${CONFIG_FILE} and the schema copy in the current repository`,
    maxPositionals: 0,
    flags: {},
    passthrough: false,
    refreshesSchema: false,
    // It creates weka.json.
    standalone: true,
    handler: (_parsed, context) => init(context),
  },
  {
    name: "new",
    aliases: [],
    args: REQUIRED_BRANCH,
    summary:
      "Create a worktree from a branch, or from the default branch, and start its dev container",
    maxPositionals: 1,
    flags: {
      "--code": "Open it in VS Code once its dev container has started",
      "--shell": "Open a shell in the dev container once it has started",
    },
    valueFlags: {
      "--from": {
        value: "<branch>",
        summary:
          "Create the branch from this one, instead of from the default branch",
      },
      "--name": {
        value: "<name>",
        summary:
          "Name the worktree's folder and dev container this, instead of after the branch",
      },
    },
    passthrough: false,
    refreshesSchema: true,
    candidates: "branches",
    handler: newWorktree,
  },
  {
    name: "up",
    aliases: [],
    args: BRANCH,
    summary: "Start the dev container",
    maxPositionals: 1,
    flags: {
      "--code": "Open it in VS Code once its dev container has started",
      "--rebuild": REBUILD,
      "--shell": "Open a shell in the dev container once it has started",
      "--yes": YES,
    },
    passthrough: false,
    // The handler refreshes the target worktree's copy, not the current one's.
    refreshesSchema: false,
    handler: upCommand,
  },
  {
    name: "down",
    aliases: [],
    args: BRANCH,
    summary: "Stop the dev container",
    maxPositionals: 1,
    flags: {},
    passthrough: false,
    refreshesSchema: false,
    handler: downWorktree,
  },
  {
    name: "shell",
    aliases: [],
    args: BRANCH,
    summary: "Open a shell in the dev container, starting it if needed",
    maxPositionals: 1,
    flags: { "--rebuild": REBUILD, "--yes": YES },
    passthrough: false,
    refreshesSchema: false,
    handler: shellCommand,
  },
  {
    name: "exec",
    aliases: [],
    args: `${BRANCH} -- <command>`,
    summary: "Run a command in the dev container",
    maxPositionals: 1,
    flags: {},
    passthrough: true,
    refreshesSchema: false,
    handler: execWorktree,
  },
  {
    name: "code",
    aliases: [],
    args: BRANCH,
    summary:
      "Open the worktree's dev container in VS Code, starting it if needed",
    maxPositionals: 1,
    flags: { "--rebuild": REBUILD, "--yes": YES },
    passthrough: false,
    refreshesSchema: false,
    handler: codeCommand,
  },
  {
    name: "env",
    aliases: [],
    args: BRANCH,
    summary: "List the environment variables that the dev container gets",
    maxPositionals: 1,
    flags: {
      "--reveal":
        "Show the values that come from the host, instead of ********",
    },
    passthrough: false,
    refreshesSchema: false,
    handler: envWorktree,
  },
  {
    name: "rm",
    aliases: ["remove"],
    args: REQUIRED_BRANCH,
    summary:
      "Remove a worktree and its dev container, with the volumes of its Compose project",
    maxPositionals: 1,
    flags: {
      "--force":
        "Remove it even with uncommitted, unpushed or unmerged work, or when its container can't be removed",
      "--yes":
        "Ask nothing: remove the worktree with its containers, volumes and images, and keep the branch",
      "--delete-branch": "Also delete its branch (kept by default)",
      "--keep-images": "Keep the images that were built for it",
    },
    passthrough: false,
    refreshesSchema: false,
    // rm refuses the worktree that the current folder is in.
    candidates: "other-worktrees",
    handler: removeWorktreeCommand,
  },
  {
    name: "prune",
    aliases: [],
    args: "",
    summary:
      "Remove worktrees whose branches are merged or not on the remote, with their dev containers and the volumes of their Compose projects",
    maxPositionals: 0,
    flags: {
      "--all":
        "Also consider every other worktree, including never-pushed work (never the default branch's worktree)",
      "--at-default":
        "Also prune worktrees whose branch is at the default branch's tip",
      "--dry-run": "List what would be removed and skipped, and change nothing",
      "--yes":
        "Ask nothing: remove the worktrees with their containers, volumes, images and branches",
      "--force":
        "Remove even with uncommitted, unpushed or unmerged work, or when a container can't be removed",
      "--keep-images": "Keep the images that were built for the worktrees",
    },
    passthrough: false,
    refreshesSchema: false,
    handler: pruneWorktrees,
  },
  {
    name: "ls",
    aliases: ["list"],
    args: "",
    summary: "List worktrees, with their dev containers and ports",
    maxPositionals: 0,
    flags: {},
    passthrough: false,
    refreshesSchema: false,
    handler: lsWorktrees,
  },
  {
    name: "cd",
    aliases: [],
    args: BRANCH,
    summary: "Change to a worktree's folder",
    maxPositionals: 1,
    flags: {},
    passthrough: false,
    refreshesSchema: false,
    candidates: "other-worktrees",
    defaultsTo: "the primary clone",
    standalone: true,
    handler: cdCommand,
  },
  {
    name: "path",
    aliases: [],
    args: BRANCH,
    summary: "Print a worktree's folder",
    maxPositionals: 1,
    flags: {},
    passthrough: false,
    refreshesSchema: false,
    defaultsTo: "the primary clone",
    standalone: true,
    handler: pathCommand,
  },
  {
    name: "about",
    aliases: [],
    args: "[--laser]",
    summary: "Print the weka logo, version and install location",
    maxPositionals: 0,
    flags: { "--laser": "Give the weka laser eyes" },
    passthrough: false,
    refreshesSchema: false,
    standalone: true,
    handler: (parsed, context) => ({
      exitCode: 0,
      stdout: `${logo(context.color, parsed.flags.includes("--laser"))}\nweka ${context.version}\nInstalled in ${INSTALL_DIR}\n`,
      stderr: "",
    }),
  },
  {
    name: "setup",
    aliases: [],
    args: "[<url> [<dir>]]",
    summary:
      "Clone a repository, or adopt the clone you are in, create its worktrees folder, and offer to set up your shell",
    maxPositionals: 2,
    flags: {},
    passthrough: false,
    refreshesSchema: false,
    // It reads weka.json after cloning.
    standalone: true,
    handler: setup,
  },
  {
    name: "completion",
    aliases: [],
    args: `<${SHELLS.join("|")}>`,
    summary:
      "Print a script that adds tab completion and weka cd to your shell",
    maxPositionals: 1,
    flags: {},
    passthrough: false,
    refreshesSchema: false,
    candidates: SHELLS,
    standalone: true,
    handler: completionCommand,
  },
];

/** A command for each harness of the weka.json, and for the built-in one. */
export function harnessCommands(config?: Config): Command[] {
  return [...resolveHarnesses(config?.harnesses).keys()]
    .toSorted()
    .map((name) => ({
      name,
      aliases: [],
      args: `${BRANCH} [-- <args>]`,
      summary: `Run ${name} in the dev container, starting it if needed`,
      maxPositionals: 1,
      flags: {},
      passthrough: "optional",
      refreshesSchema: false,
      handler: (parsed, context) => runHarness(name, parsed, context),
    }));
}

export function findCommand(name: string): Command | undefined {
  return COMMANDS.find(
    (command) => command.name === name || command.aliases.includes(name),
  );
}

export function usageLine(command: Command): string {
  return `weka ${usageOf(command)}`;
}

export function rootHelp(
  harnesses: readonly Command[] = harnessCommands(),
): string {
  // Listed together, so that both parts line up.
  const lines = commandList([...COMMANDS, ...harnesses]).split("\n");
  return `Usage: weka <command> [options]

Commands:
${lines.slice(0, COMMANDS.length).join("\n")}

Harnesses:
${lines.slice(COMMANDS.length).join("\n")}

Options:
  -h, --help     Show this help, or help for a command
  -v, --version  Show the version

Run 'weka <command> --help' for more about a command.
`;
}

function commandHelp(command: Command): string {
  const sections = [`Usage: ${usageLine(command)}\n\n${command.summary}.`];
  if (command.aliases.length > 0) {
    sections.push(`Aliases: ${command.aliases.join(", ")}`);
  }
  if (command.args.includes("<branch or name>")) {
    const noTerminal = " Without a terminal, weka fails instead of asking.";
    const defaults = command.args.includes("[<branch or name>]")
      ? command.defaultsTo === undefined
        ? " Defaults to the worktree or primary clone you are in."
        : ` Defaults to ${command.defaultsTo}.`
      : ` When it is left out, weka asks for it.${noTerminal}`;
    sections.push(
      `Arguments:\n  <branch or name>  A branch or worktree name.${defaults}`,
    );
  }
  if (command.name === "setup") {
    sections.push(
      "Arguments:\n  <url>  The repository to clone. Omit it to adopt the clone containing the current folder.\n  <dir>  The folder to clone into. Defaults to the repository's name.",
    );
  }
  if (command.passthrough === "optional") {
    sections.push(
      `<args>            Arguments for ${command.name}, after \`--\`.`,
    );
  } else if (command.passthrough) {
    sections.push("<command>         The command to run, after `--`.");
  }
  sections.push(optionsHelp(command));
  return `${sections.join("\n\n")}\n`;
}

function failure(stderr: string): RunResult {
  return { exitCode: 1, stdout: "", stderr };
}

/** Runs the command, once it has the `<branch or name>` it needs. */
async function askThenRun(
  command: Command,
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  const ready = await askForMissing(command, parsed, context);
  return "exitCode" in ready ? ready : command.handler(ready, context);
}

/**
 * Checks weka.json before `command` runs, and refreshes what weka keeps in the
 * repository. Returns warnings to show, or the error when it can't run.
 */
function prepareToRun(command: Command, context: Context): string[] | string {
  const loaded = loadConfig(context.cwd, context.version);
  const problem = configProblem(loaded, context.version);
  if (problem !== undefined) return problem;
  if (loaded.status !== "ok") return [];
  if (command.refreshesSchema) {
    try {
      installSchema(loaded.root);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return `weka ${command.name}: can't write ${LOCAL_SCHEMA_PATH}: ${reason}\n`;
    }
  }
  const primary = primaryCloneRoot(loaded.root);
  if (primary === undefined) return [];
  return checkPrimaryClone(primary, {
    now: Date.now(),
    intervalMinutes:
      loaded.config.updateCheck?.intervalMinutes ?? DEFAULT_INTERVAL_MINUTES,
  });
}

export async function runCommand(
  command: Command,
  args: readonly string[],
  context: Context,
): Promise<RunResult> {
  if (asksForHelp(args))
    return { exitCode: 0, stdout: commandHelp(command), stderr: "" };

  // npm's PowerShell launcher for weka loses the dashes unless they are quoted.
  const hint =
    process.platform === "win32"
      ? `. In PowerShell, quote the dashes: weka ${command.name} '--' <command>. Or run 'weka setup', which offers to fix that.`
      : "";
  const parsed = parseArguments(command, args, hint);
  if (typeof parsed === "string") {
    return failure(
      `weka ${command.name}: ${parsed}\n\nUsage: ${usageLine(command)}\n`,
    );
  }

  const warnings =
    command.standalone === true ? [] : prepareToRun(command, context);
  if (typeof warnings === "string") return failure(warnings);

  const result = await askThenRun(command, parsed, context);
  if (warnings.length === 0) return result;
  return {
    ...result,
    stderr: `${warnings.join("\n")}\n${result.stderr}`,
  };
}

const GENERATED_DEVCONTAINER = [
  ".devcontainer/devcontainer.json",
  ".devcontainer.json",
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A new weka.json: the required keys, then the others commented out. */
function configTemplate(version: string): string {
  return `{
  "$schema": ${JSON.stringify(`./${LOCAL_SCHEMA_PATH}`)},
  // The oldest weka that may run in this repository.
  "minimumVersion": ${JSON.stringify(version)},

  // The dev container for each worktree, in the format of devcontainer.json.
  // weka new and weka up need it to start a container.
  // "devcontainer": {
  //   "image": "mcr.microsoft.com/devcontainers/base:ubuntu",
  // },

  // Container ports, by name. Each worktree gets its own host port for each.
  // "ports": {
  //   "web": 3000,
  // },

  // Environment variables for the dev container, from the host or set here.
  // "env": {
  //   "NPM_TOKEN": { "fromHost": "WEKA_NPM_TOKEN", "lifetime": "setup" },
  // },

  // Your own commands for the dev container, as Node.js files.
  // "cli": {
  //   "my-cli": "tools/my-cli.mts",
  // },

  // Where worktrees go. Defaults to <repo-name>.worktrees/ beside the clone.
  // "worktreesFolder": "worktrees",

  // The branch that new worktrees start from. Detected from origin by default.
  // "defaultBranch": "main",
}
`;
}

function init(context: Context): RunResult {
  const root = findRepoRoot(context.cwd);
  if (root === undefined) {
    return failure("weka init: not inside a git repository\n");
  }
  // Only this repository's own weka.json counts; one in a parent folder
  // outside the repository doesn't.
  const file = join(root, CONFIG_FILE);
  if (existsSync(file)) {
    return failure(`weka init: ${file} already exists\n`);
  }

  // weka.json is written last, so a failure never leaves one that blocks a rerun.
  try {
    installSchema(root);
  } catch (error) {
    return failure(
      `weka init: couldn't write ${LOCAL_SCHEMA_PATH}: ${errorMessage(error)}\n`,
    );
  }

  let stderr = "";
  const treated: string[] = [];
  const vscode = associateJsonc(root);
  if (vscode.warning === undefined) {
    treated.push("in VS Code (.vscode/settings.json)");
  } else {
    stderr += `warning: ${vscode.warning}\n`;
  }
  try {
    addGitAttribute(root);
    treated.push("on GitHub (.gitattributes)");
  } catch (error) {
    stderr += `warning: couldn't update .gitattributes: ${errorMessage(error)}\n`;
  }

  try {
    writeFileSync(file, configTemplate(context.version));
  } catch (error) {
    return failure(
      `${stderr}weka init: couldn't write ${file}: ${errorMessage(error)}\n`,
    );
  }

  let stdout = `Created ${CONFIG_FILE} and ${LOCAL_SCHEMA_PATH}.\nUncomment the "devcontainer" section of ${CONFIG_FILE} to give each worktree a dev container.\n`;
  if (treated.length > 0) {
    stdout += `Treating ${CONFIG_FILE} as JSON with comments ${treated.join(" and ")}.\n`;
  }
  const existing = GENERATED_DEVCONTAINER.filter((path) =>
    existsSync(join(root, path)),
  );
  for (const path of existing) {
    stderr +=
      `warning: ${path} already exists and would collide with the file weka generates in each worktree.\n` +
      `  Move its contents into the "devcontainer" section of ${CONFIG_FILE}, then remove it.\n`;
  }
  stdout += `Add these to .gitignore, and don't commit them:
  ${LOCAL_SCHEMA_DIR}/   (a copy of the schema that weka keeps up to date; a fresh clone gets it from weka up or weka new)
`;
  if (existing.length === 0) {
    stdout += `  .devcontainer/devcontainer.json   (weka generates it in each worktree; don't edit it by hand)\n`;
    stdout += `  .devcontainer/weka.compose.override.yml   (weka generates it too, when the config uses Compose)\n`;
  }
  return { exitCode: 0, stdout, stderr };
}
