/**
 * What `@dalyisaac/weka/common` exports: the parts for a custom CLI that runs in
 * a dev container. See docs/custom-clis.md. This is public API, so removing or
 * changing an export breaks other people's CLIs.
 */
export {
  loadWekaConfig as loadConfig,
  parseConfig,
  port,
  worktree,
  type Port,
  type Worktree,
} from "./container-info.mts";
export {
  runCli,
  type Cli,
  type CliArgument,
  type CliCommand,
  type CliInput,
  type CliOption,
} from "./custom-cli.mts";
export { slugify } from "./names.mts";
export { exec, type ExecOptions } from "./run-program.mts";
export { ExecError, WekaError } from "./weka-error.mts";

export type { Colour } from "./colour.mts";
export type { Config, LoadedConfig } from "./config.mts";
