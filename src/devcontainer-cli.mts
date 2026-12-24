import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";

import {
  exec,
  podmanAsDocker,
  type ExecOptions,
  type ExecResult,
} from "./exec.mts";

/**
 * The script of the dev container CLI that is installed with weka, so that
 * users don't install it, and always get the version weka is tested with.
 * WEKA_DEVCONTAINER_CLI names another script, for weka's own tests.
 */
function cliScript(): string {
  const override = process.env["WEKA_DEVCONTAINER_CLI"];
  if (override) return override;
  const require = createRequire(import.meta.url);
  const manifest = require.resolve("@devcontainers/cli/package.json");
  return join(dirname(manifest), "devcontainer.js");
}

/**
 * Turns off the tips that Docker prints in a terminal after some commands, such
 * as one for Docker Debug after every `docker exec`. The first name is for
 * older versions. Neither replaces what the user has set.
 */
const NO_TIPS = { DOCKER_CLI_HINTS: "false", DOCKER_CLI_HOOKS: "false" };

/** Compiled, this file and that one are .mjs. */
const TEMP_FOLDER = new URL(
  `./devcontainer-temp${extname(import.meta.url)}`,
  import.meta.url,
).href;

/**
 * Runs the dev container CLI. It runs in Node directly, because the .cmd file
 * that npm makes for it on Windows can't take arguments with line breaks.
 * `args` starts with the subcommand, and only subcommands take --docker-path.
 */
export function runDevcontainer(
  args: readonly string[],
  options: ExecOptions = {},
): ExecResult {
  const env = { ...NO_TIPS, ...(options.env ?? process.env) };
  const podman = podmanAsDocker(env);
  const engine = podman === undefined ? [] : ["--docker-path", podman];
  const [subcommand = [], ...rest] = args;
  return exec(
    process.execPath,
    ["--import", TEMP_FOLDER, cliScript()].concat(subcommand, engine, rest),
    { ...options, env },
  );
}
