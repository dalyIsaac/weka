import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { Context } from "./commands.mts";
import { completionScript } from "./completion-scripts.mts";
import { askYesNo } from "./confirm.mts";
import { exec } from "./exec.mts";
import { setUpPowerShell } from "./powershell.mts";
import { setUpProfiles, type SetupOutput } from "./profile.mts";

const NOTHING: SetupOutput = { stdout: "", stderr: "" };
const NEXT = "Open a new terminal to use it.";

/** What decides which shell to set up, and where. Tests pass their own. */
export interface Machine {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
}

const thisMachine = (): Machine => ({
  platform: process.platform,
  env: process.env,
  home: homedir(),
});

/**
 * `path` quoted for bash and zsh. It names the home folder by its variable,
 * because startup files are often synced between machines.
 */
export function quotePath(path: string, home: string): string {
  return path.startsWith(`${home}/`)
    ? `"$HOME${path.slice(home.length).replaceAll(/[\\"$`]/g, "\\$&")}"`
    : `'${path.replaceAll("'", "'\\''")}'`;
}

/** The startup file that bash reads in a new terminal. */
function bashProfile({ platform, home }: Machine): string {
  // Terminals on macOS start login shells, which read only the first of these.
  const names =
    platform === "darwin"
      ? [".bash_profile", ".bash_login", ".profile"]
      : [".bashrc"];
  const paths = names.map((name) => join(home, name));
  return paths.find((path) => existsSync(path)) ?? join(home, names[0] ?? "");
}

/** zsh's startup file. zsh is asked for its folder, because ~/.zshenv can set it without exporting it. */
function zshProfile({ env, home }: Machine): string {
  const asked = exec(
    env["SHELL"] ?? "zsh",
    ["-c", 'print -r -- "${ZDOTDIR:-$HOME}"'],
    { env, timeoutMs: 20_000 },
  );
  const folder = asked.ok ? asked.stdout.split("\n").at(-1) : undefined;
  return join(folder || home, ".zshrc");
}

/** What differs between the shells that load completion from a startup file. */
const POSIX_SHELLS = {
  bash: {
    profile: bashProfile,
    // Other shells can read ~/.profile too.
    load: (path: string) => [
      `if [ -n "$BASH_VERSION" ] && [ -r ${path} ]; then . ${path}; fi`,
    ],
  },
  zsh: {
    profile: zshProfile,
    load: (path: string) => [
      `if [[ -r ${path} ]]; then`,
      "  if ! (( $+functions[compdef] )); then autoload -Uz compinit && compinit; fi",
      `  . ${path}`,
      "fi",
    ],
  },
};

/** Finds the line that a shell's script says to add to its startup file. */
function byHand(shell: string): RegExp {
  return new RegExp(`^[^#\\n]*weka completion ${shell}`, "m");
}

function setUpPosixShell(
  shell: keyof typeof POSIX_SHELLS,
  context: Context,
  machine: Machine,
): Promise<SetupOutput> {
  const { profile, load } = POSIX_SHELLS[shell];
  const added = byHand(shell);
  return setUpProfiles(context, {
    profiles: [profile(machine)],
    script: `weka.${shell}`,
    content: completionScript(shell),
    load: (path) => load(quotePath(path, machine.home)),
    newline: "\n",
    isDone: (text) => added.test(text),
    about: `weka can add tab completion and 'weka cd' to ${shell}, with a block in your startup file:\n`,
    question: `Set up tab completion for ${shell}?`,
    next: NEXT,
  });
}

/**
 * fish loads every file in conf.d when it starts, so its config stays as it is.
 * It only loads the completions folder at the first completion, which is too
 * late for the function that `weka cd` needs. The file can't be weka.fish: it
 * would hide the one that `weka up` writes to a container's /etc/fish/conf.d.
 */
async function setUpFish(
  context: Context,
  { env, home }: Machine,
): Promise<SetupOutput> {
  const config = env["XDG_CONFIG_HOME"] || join(home, ".config");
  const path = join(config, "fish", "conf.d", "weka-completion.fish");
  const main = join(config, "fish", "config.fish");
  const script = completionScript("fish");
  const old = existsSync(path) ? readFileSync(path) : undefined;
  if (old?.equals(script) === true) return NOTHING;
  if (
    old === undefined &&
    existsSync(main) &&
    byHand("fish").test(readFileSync(main, "utf8"))
  ) {
    return NOTHING;
  }
  const [title = ""] = script.toString("utf8").split("\n");
  if (old !== undefined && !old.toString("utf8").startsWith(title)) {
    return {
      stdout: "",
      stderr: `warning: left ${path} alone, because weka didn't write it. Remove it and run 'weka setup' again.\n`,
    };
  }
  const about = `weka can add tab completion and 'weka cd' to fish, in this file:\n  ${path}\n`;
  if (
    old === undefined &&
    !(await askYesNo(context, about, "Set up tab completion for fish?", true))
  ) {
    return NOTHING;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, script);
  const verb = old === undefined ? "Added" : "Updated";
  return { stdout: `${verb} ${path}.\n${NEXT}\n`, stderr: "" };
}

/**
 * Offers to add tab completion to the user's login shell. Does nothing on
 * Windows, for other shells, or when nobody can answer.
 */
export async function setUpCompletion(
  context: Context,
  machine: Machine = thisMachine(),
): Promise<SetupOutput> {
  if (context.interactive !== true || machine.platform === "win32") {
    return NOTHING;
  }
  const shell = basename(machine.env["SHELL"] ?? "");
  try {
    if (shell === "bash" || shell === "zsh") {
      return await setUpPosixShell(shell, context, machine);
    }
    return shell === "fish" ? await setUpFish(context, machine) : NOTHING;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      stdout: "",
      stderr: `warning: couldn't set up tab completion for ${shell}: ${reason}\n`,
    };
  }
}

/** Offers to set up the shell that the user runs weka from. */
export async function setUpShell(context: Context): Promise<SetupOutput> {
  const powerShell = await setUpPowerShell(context);
  const completion = await setUpCompletion(context);
  return {
    stdout: powerShell.stdout + completion.stdout,
    stderr: powerShell.stderr + completion.stderr,
  };
}
