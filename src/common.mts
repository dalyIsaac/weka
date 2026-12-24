/**
 * What `@dalyisaac/weka/common` exports: the parts for a custom CLI that runs in
 * a dev container. See docs/custom-clis.md. This is public API, so removing or
 * changing an export breaks other people's CLIs. Each export needs the public tag,
 * as CONTRIBUTING.md says.
 */

/** @public */
export {
  loadWekaConfig as loadConfig,
  parseConfig,
  port,
  worktree,
  type Port,
  type Worktree,
} from "./container-info.mts";
/** @public */
export {
  runCli,
  type Cli,
  type CliArgument,
  type CliCommand,
  type CliInput,
  type CliOption,
} from "./custom-cli.mts";
/** @public */
export { slugify } from "./names.mts";
/** @public */
export { exec, type ExecOptions } from "./run-program.mts";
/** @public */
export { ExecError, WekaError } from "./weka-error.mts";

/** @public */
export type { Colour } from "./colour.mts";
/** @public */
export type { Config, LoadedConfig } from "./config.mts";
