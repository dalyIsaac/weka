import { basename, resolve } from "node:path";

import { worktreeColour, type Colour } from "./colour.mts";
import {
  CONFIG_FILE,
  loadConfig,
  parseConfigText,
  portEnvName,
  type Config,
  type LoadedConfig,
} from "./config.mts";
import { git } from "./git.mts";
import { savedName } from "./recorded-name.mts";
import { getVersion } from "./version.mts";
import { WekaError } from "./weka-error.mts";

/** Reads the text of a weka.json. Throws a WekaError that lists every problem when it isn't valid. */
export function parseConfig(text: string): Config {
  const parsed = parseConfigText(text);
  if (parsed.ok) return parsed.config;
  throw invalid(CONFIG_FILE, parsed.errors);
}

function invalid(file: string, errors: readonly string[]): WekaError {
  return new WekaError(
    `${file} is invalid:\n${errors.map((error) => `  ${error}`).join("\n")}`,
  );
}

/**
 * Loads the weka.json for the folder `from`, as weka finds it: in the folder, or
 * the nearest one above it in the repository. Throws a WekaError when there is
 * none, when it isn't valid, and when it needs a newer weka than this package.
 */
export function loadWekaConfig(from: string = process.cwd()): LoadedConfig {
  const version = getVersion();
  const loaded = loadConfig(from, version);
  switch (loaded.status) {
    case "ok": {
      const { file, root, config } = loaded;
      return { file, root, config };
    }
    case "invalid":
      throw invalid(loaded.file, loaded.errors);
    case "outdated":
      throw new WekaError(
        `${loaded.file} needs weka ${loaded.minimumVersion} or later, but this project has ${version}. Upgrade with: npm install @dalyisaac/weka@latest`,
      );
    default:
      throw new WekaError(`no ${CONFIG_FILE} found for ${resolve(from)}`);
  }
}

export interface Worktree {
  /** What weka calls the worktree. It stays the same when another branch is checked out. */
  name: string;
  /** The branch that is checked out now, or undefined when HEAD is detached. */
  branch: string | undefined;
  /** The worktree's root folder. In a dev container, its path in the container. */
  path: string;
  /** The worktree's colour, as in its VS Code window. */
  colour: Colour;
}

/** The worktree that holds the folder `from`. Throws a WekaError outside a git repository. */
export function worktree(from: string = process.cwd()): Worktree {
  const top = git(from, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || top.stdout === "") {
    throw new WekaError(
      `${resolve(from)} isn't in a git worktree${top.stderr === "" ? "" : `: ${top.stderr}`}`,
    );
  }
  const path = resolve(top.stdout);
  const head = git(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = head.ok ? head.stdout : undefined;
  const name = savedName(path) ?? branch ?? basename(path);
  return { name, branch, path, colour: worktreeColour(name) };
}

export interface Port {
  /** The port to listen on in the container. */
  container: number;
  /** The port on the developer's machine that leads to it. */
  host: number;
}

function portFrom(variable: string, name: string): number {
  const value = process.env[variable];
  if (value === undefined) {
    throw new WekaError(
      `${variable} isn't set, so port '${name}' isn't known. It is only set in the dev container. If you are in it, declare the port in "ports" in ${CONFIG_FILE} and run 'weka up' on your machine.`,
    );
  }
  const number = /^\d{1,5}$/.test(value) ? Number(value) : 0;
  if (number < 1 || number > 65535) {
    throw new WekaError(`${variable} isn't a port number: '${value}'`);
  }
  return number;
}

/**
 * The port that `ports` in weka.json calls `name`, from the variables that weka
 * sets in the dev container. Throws a WekaError when they aren't set.
 */
export function port(name: string): Port {
  const suffix = portEnvName(name);
  return {
    container: portFrom(`WEKA_PORT_${suffix}`, name),
    host: portFrom(`WEKA_HOST_PORT_${suffix}`, name),
  };
}
