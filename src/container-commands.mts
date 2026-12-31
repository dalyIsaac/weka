import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { z } from "zod";

import { addClaim, otherClaimant, readClaims } from "./claims.mts";
import { installClisScript } from "./cli-commands.mts";
import { worktreeColour } from "./colour.mts";
import {
  FIXED_TIMES_OUTPUT,
  composeArgs,
  composeBuildContents,
  composeConfig,
  ensureImage,
  findContainers,
  fixedTimesEnv,
  imageContents,
  isPodman,
  isRootlessPodman,
  projectEnv,
  pullImage,
  removeContainers,
  runAsRoot,
  stopContainers,
  stopRunning,
  supportsFixedTimes,
  worktreeContainers,
  type ComposeBuild,
  type ComposeModel,
  type Container,
} from "./container.mts";
import {
  CONFIG_FILE,
  LOCAL_SCHEMA_PATH,
  loadConfig,
  outdatedMessage,
  type LoadedConfig,
} from "./config.mts";
import { askYesNo } from "./confirm.mts";
import {
  COMPOSE_OVERRIDE_FILE,
  LABEL_CONFIG,
  composeProjectName,
  configHash,
  generateDevcontainer,
  podmanOptions,
  renderDevcontainer,
  type GenerateInput,
  type Generated,
  type PodmanOptions,
  type PortMapping,
} from "./devcontainer-config.mts";
import { runScript, type InContainer } from "./container-links.mts";
import {
  gitSetUpScript,
  hostGit,
  TRUST_SCRIPT,
  trustedPath,
  type GitSetUp,
} from "./git-settings.mts";
import {
  FORWARDED_TOKEN,
  githubEntry,
  githubHostEnv,
  hasGithubToken,
} from "./github.mts";
import { allowedHosts, limitNetwork, type NetworkLimits } from "./network.mts";
import { startSigner } from "./signer.mts";
import {
  containerHostValues,
  declaredVariables,
  envEntries,
  remoteEnvOptions,
  renderVariables,
  sessionHostEnv,
  wekaVariables,
  type DeclaredVariable,
} from "./env.mts";
import { runDevcontainer } from "./devcontainer-cli.mts";
import { baseImages } from "./dockerfile.mts";
import { exec, execShell, type ExecResult } from "./exec.mts";
import { git } from "./git.mts";
import {
  TOKEN_HINT,
  createHarnessVolume,
  harnessVolume,
  hasProgram,
  hasSavedLogin,
  isSignedIn,
  setUpHarnesses,
  type SetUp,
} from "./harness-files.mts";
import { claudeTokenEnv, harnessEnv, resolveHarnesses } from "./harnesses.mts";
import { addKnownHosts } from "./known-hosts.mts";
import { canonicalPath } from "./paths.mts";
import { heldPorts, reservePorts, type WorktreeKey } from "./ports.mts";
import {
  checkContainerEngine,
  checkPrerequisites,
  prerequisiteError,
} from "./prerequisites.mts";
import { recordedName } from "./recorded-name.mts";
import { installSchema } from "./schema.mts";
import {
  createHistoryFolder,
  historyBlock,
  historyFolder,
  setUpHistory,
} from "./history.mts";
import { setUpTerminalsCommand } from "./title-bar.mts";
import { substituteVariables, type LocalVariables } from "./variables.mts";
import { containing, locate, primaryNamed, type Repo } from "./repo.mts";
import {
  listEntries,
  primaryEntry,
  resolveEntry,
  slugClashes,
  type Entry,
} from "./worktrees.mts";

import type { Config } from "./config.mts";
import type { Context, Parsed, RunResult } from "./commands.mts";

export const DEVCONTAINER_DIR = ".devcontainer";
export const DEVCONTAINER_FILE = "devcontainer.json";

/**
 * Exists in a worktree's git admin directory while its new container is being
 * set up, so it is left behind when that fails or is interrupted. The dev
 * container CLI doesn't run a failed postCreateCommand again, and then reports
 * success.
 */
const SETUP_MARKER = "weka-setup-unfinished";

/** What `weka up` does with the worktree's container. */
export type UpAction =
  | { action: "create" }
  | { action: "recreate"; reason: string }
  | { action: "start" }
  | { action: "none" };

/** The worktree's container as it is now. */
interface Current {
  /** Its weka.config label. */
  label: string | undefined;
  running: boolean;
  /** Whether its setup never completed. */
  unfinished: boolean;
}

/** A weka.config label value: the hash of the configuration, then that of the built images. */
const FINGERPRINT = /^([0-9a-f]{16})\.([0-9a-f]{16})$/;

/**
 * Decides what to do with a worktree's container. `label` is the fingerprint of
 * what would be made now.
 */
export function decideUp(
  container: Current | undefined,
  label: string,
  rebuild: boolean,
): UpAction {
  if (container === undefined) return { action: "create" };
  if (rebuild) return { action: "recreate", reason: "--rebuild was given" };
  if (container.label !== label) {
    const [, oldConfig, oldImage] =
      FINGERPRINT.exec(container.label ?? "") ?? [];
    const [, config, image] = FINGERPRINT.exec(label) ?? [];
    const imageChanged = oldImage !== undefined && oldImage !== image;
    const reason = !imageChanged
      ? "the configuration changed"
      : oldConfig === config
        ? "the image changed"
        : "the configuration and the image changed";
    return { action: "recreate", reason };
  }
  if (container.unfinished) {
    return { action: "recreate", reason: "its setup didn't finish" };
  }
  return { action: container.running ? "none" : "start" };
}

export interface Target {
  repo: Repo;
  entry: Entry;
  key: WorktreeKey;
}

/** Refuses `entry` when weka can't tell its containers and ports from another worktree's. */
function refuseSharedName(
  repo: Repo,
  entry: Entry,
  worktrees: readonly Entry[],
  isPrimary: boolean,
): void {
  // The primary clone can't be moved, so only a claim on its name stops it.
  const [clash] = isPrimary ? [] : slugClashes(entry, worktrees);
  if (clash !== undefined) {
    throw new Error(
      `${entry.path} and ${clash.path} have the same folder name, so weka can't tell their containers and ports apart. Rename one with 'git worktree move'.`,
    );
  }
  const holder = otherClaimant(
    readClaims(repo.primary),
    entry.path,
    entry.slug,
  );
  if (holder === undefined) return;
  const remedy = isPrimary
    ? "Remove that worktree with 'weka rm'."
    : `Rename ${entry.path} with 'git worktree move'.`;
  throw new Error(
    `the dev container called ${entry.slug} belongs to ${holder.path}, which used this folder name first. ${remedy}`,
  );
}

/**
 * The worktree chosen in a prompt or named by the argument, or else the one
 * containing the current folder. The primary clone counts as one, and a
 * worktree wins over it when both have the name.
 */
export function findTarget(context: Context, parsed: Parsed): Target {
  const input = parsed.positionals[0];
  const repo = locate(context);
  if (typeof repo === "string") throw new Error(repo.replace(/^weka: /, ""));

  const worktrees = listEntries(repo.primary);
  const primary = primaryEntry(repo.primary);
  let entry: Entry | undefined;
  if (input === undefined) {
    // A worktree inside the primary clone's folder is the innermost.
    entry = containing(
      repo.cwd,
      primary === undefined ? worktrees : [...worktrees, primary],
    );
    // askForMissing has already asked, or failed.
    if (entry === undefined) throw new Error("pass a branch or name");
  } else {
    entry =
      resolveEntry(repo.primary, input, parsed.worktree) ??
      (primaryNamed(repo.primary, input) && primary);
    if (entry === undefined) throw new Error(`no worktree named ${input}`);
  }
  refuseSharedName(repo, entry, worktrees, entry.path === primary?.path);
  const key = { repo: canonicalPath(repo.primary), worktree: entry.slug };
  return { repo, entry, key };
}

/** The worktree's dev container, running or not. */
export function ownContainer({ key, entry }: Target): Container | undefined {
  return findContainers(key, entry.path)[0];
}

/** Throws unless the tools are installed and the container engine answers. */
export function requireTools(tools: readonly string[]): void {
  const problems = checkPrerequisites({ tools });
  if (problems.length > 0) {
    // failure() puts the command's name in front, in place of "weka: ".
    throw new Error(
      prerequisiteError(problems)
        .replace(/^weka: /, "")
        .trimEnd(),
    );
  }
  const engine = checkContainerEngine();
  if (engine !== undefined) throw new Error(engine);
}

export function failure(
  command: string,
  error: unknown,
  warnings = "",
): RunResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    exitCode: 1,
    stdout: "",
    stderr: `${warnings}weka ${command}: ${message}\n`,
  };
}

/** The target worktree's own weka.json, which can differ from branch to branch. */
export function loadTarget(entry: Entry, context: Context): LoadedConfig {
  if (!existsSync(entry.path)) {
    throw new Error(`the folder ${entry.path} is missing`);
  }
  const loaded = loadConfig(entry.path, context.version);
  if (loaded.status === "ok") return loaded;
  if (loaded.status === "none") {
    throw new Error(`${entry.path} has no ${CONFIG_FILE}`);
  }
  if (loaded.status === "outdated") {
    const { file, minimumVersion } = loaded;
    throw new Error(
      outdatedMessage(context.version, file, minimumVersion).trimEnd(),
    );
  }
  throw new Error(
    `${loaded.file} is invalid:\n${loaded.errors.map((e) => `  ${e}`).join("\n")}`,
  );
}

/** The Compose files of a devcontainer section, or undefined when it doesn't use Compose. */
function composeFilesOf(
  devcontainer: Readonly<Record<string, unknown>>,
): string[] | undefined {
  const files = devcontainer["dockerComposeFile"];
  const list: unknown[] = Array.isArray(files) ? files : [files];
  return list.every((file) => typeof file === "string") ? list : undefined;
}

function gitPath(worktree: string, args: readonly string[]): string {
  const result = git(worktree, ["rev-parse", ...args]);
  if (!result.ok) throw new Error(`git rev-parse failed: ${result.stderr}`);
  return resolve(result.stdout);
}

/** weka writes these files, so they can't also belong to the repository. */
function refuseTrackedFiles(worktree: string): void {
  const result = git(worktree, [
    "ls-files",
    "--",
    `${DEVCONTAINER_DIR}/${DEVCONTAINER_FILE}`,
    `${DEVCONTAINER_DIR}/${COMPOSE_OVERRIDE_FILE}`,
  ]);
  if (!result.ok) throw new Error(`git ls-files failed: ${result.stderr}`);
  if (result.stdout === "") return;
  throw new Error(
    `git tracks ${result.stdout.split(/\r?\n/).join(" and ")}, which weka generates. ` +
      `Move its contents into the "devcontainer" section of ${CONFIG_FILE} and remove it from git.`,
  );
}

/** The top-level name that weka gives every devcontainer.json it writes. */
const GENERATED_NAME = /^ {2}"name": "weka-[0-9a-f]+-/m;

/** The primary clone is where a devcontainer.json of your own would be, so weka doesn't overwrite one. */
function refuseOwnFiles(worktree: string, repo: string): void {
  if (canonicalPath(worktree) !== repo) return;
  const file = join(worktree, DEVCONTAINER_DIR, DEVCONTAINER_FILE);
  if (!existsSync(file)) return;
  if (GENERATED_NAME.test(readFileSync(file, "utf8"))) return;
  throw new Error(
    `${file} isn't one that weka generated, so weka won't overwrite it. ` +
      `Move its contents into the "devcontainer" section of ${CONFIG_FILE} and delete it.`,
  );
}

function writeGenerated(worktree: string, generated: Generated): void {
  const dir = join(worktree, DEVCONTAINER_DIR);
  mkdirSync(dir, { recursive: true });
  for (const file of generated.gitFiles) {
    writeFileSync(file.path, file.content);
  }
  writeFileSync(join(dir, DEVCONTAINER_FILE), renderDevcontainer(generated));
  const override = join(dir, COMPOSE_OVERRIDE_FILE);
  if (generated.composeOverride === undefined) {
    rmSync(override, { force: true });
  } else {
    writeFileSync(override, generated.composeOverride);
  }
}

/** Returns a function that puts the files of writeGenerated back as they are now. */
function keepGenerated(worktree: string, { gitFiles }: Generated): () => void {
  const dir = join(worktree, DEVCONTAINER_DIR);
  const files = [
    join(dir, DEVCONTAINER_FILE),
    join(dir, COMPOSE_OVERRIDE_FILE),
    ...gitFiles.map((file) => file.path),
  ].map((path) => ({
    path,
    content: existsSync(path) ? readFileSync(path) : undefined,
  }));
  return () => {
    for (const { path, content } of files) {
      if (content === undefined) rmSync(path, { force: true });
      else writeFileSync(path, content);
    }
  };
}

/** The dev container CLI's own explanation, from the JSON it prints on stdout. */
function cliError(command: string, result: ExecResult): Error {
  let detail: string | undefined;
  for (const line of result.stdout.split(/\r?\n/).toReversed()) {
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value !== "object" || value === null) continue;
      const parts = ["message", "description"]
        .map((name): unknown => Reflect.get(value, name))
        .filter((part) => typeof part === "string");
      if (parts.length > 0) {
        detail = parts.join(": ");
        break;
      }
    } catch {
      // Not the JSON line.
    }
  }
  // stderr was shown live; it holds something only when the CLI didn't start.
  detail ??= result.stderr || `exit code ${result.status}`;
  return new Error(`devcontainer ${command} failed: ${detail}`);
}

/** The commands in an initializeCommand, each with what to call it in an error. */
function initializeCommands(command: unknown): [string, unknown][] {
  if (command === undefined) return [];
  return typeof command === "object" &&
    command !== null &&
    !Array.isArray(command)
    ? Object.entries(command).map(([name, value]) => [
        `initializeCommand '${name}'`,
        value,
      ])
    : [["initializeCommand", command]];
}

/** Runs a shell command, or a list of a program and its arguments. Undefined when `command` is neither. */
function runOnHost(
  command: unknown,
  variables: LocalVariables,
  env: NodeJS.ProcessEnv,
): ExecResult | undefined {
  const cwd = variables.localWorkspaceFolder;
  const substitute = (text: string): string =>
    substituteVariables(text, variables);
  if (typeof command === "string") {
    return execShell(substitute(command), { cwd, env });
  }
  if (
    !Array.isArray(command) ||
    !command.every((part) => typeof part === "string")
  ) {
    return undefined;
  }
  const [program = "", ...args] = command.map(substitute);
  // As the CLI does on Windows, so `scripts/init` names the same file.
  const path =
    process.platform === "win32" ? program.replaceAll("/", "\\") : program;
  return exec(path, args, { cwd, env, output: "stream" });
}

/**
 * Runs the config's initializeCommand on the host. The dev container CLI only
 * runs it in `up`, but Compose and the build may need what it creates.
 */
function initialize(
  command: unknown,
  variables: LocalVariables,
  env: NodeJS.ProcessEnv,
): void {
  for (const [what, value] of initializeCommands(command)) {
    // The dev container CLI skips empty commands too.
    if (value === "" || (Array.isArray(value) && value.length === 0)) continue;
    const result = runOnHost(value, variables, env);
    if (result === undefined) {
      throw new Error(`${what} must be a string or a list of strings`);
    }
    if (!result.ok) {
      const detail = result.stderr || `exit code ${result.status}`;
      throw new Error(`${what} failed: ${detail}`);
    }
  }
}

interface Images {
  worktree: string;
  devcontainer: Readonly<Record<string, unknown>>;
  /** The user's Compose files and weka's override, when the config uses Compose. */
  composeFiles: string[] | undefined;
  /** The name of the image built from a Dockerfile. */
  imageName: string;
  rebuild: boolean;
  env: NodeJS.ProcessEnv;
  variables: LocalVariables;
  warn: (text: string) => void;
}

/** The entries of a config value that should be an object; none when it is missing. */
function record(value: unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value ?? {}));
}

/** `docker pull`s what a Dockerfile builds on. Failures only warn: a base image can be local. */
function pullBases(
  images: Images,
  read: () => string,
  buildArgs: Record<string, string>,
): void {
  const { worktree, warn } = images;
  let dockerfile: string;
  try {
    dockerfile = read();
  } catch {
    // The build reads it next, and says what is wrong.
    warn("couldn't read a Dockerfile, so didn't pull its base images");
    return;
  }
  const bases = baseImages(dockerfile, buildArgs);
  for (const reference of bases.unresolved) {
    warn(`can't work out the base image ${reference}, so didn't pull it`);
  }
  for (const { image, platform } of bases.images) {
    if (!pullImage(image, worktree, platform)) {
      warn(`couldn't pull a newer base image ${image}`);
    }
  }
}

/** The text of a Compose build's Dockerfile. `compose config` prints `$` as `$$`. */
function composeDockerfile(build: ComposeBuild, dir: string): string {
  if (build.dockerfile_inline !== undefined) {
    return build.dockerfile_inline.replaceAll("$$", "$");
  }
  const context = resolve(dir, build.context ?? ".");
  return readFileSync(
    resolve(context, build.dockerfile ?? "Dockerfile"),
    "utf8",
  );
}

/** Fetches `image` again when rebuilding, and in any case makes sure it is here. */
function prepareImage(images: Images, image: string): void {
  if (images.rebuild && !pullImage(image, images.worktree)) {
    images.warn(`couldn't pull a newer ${image}`);
  }
  ensureImage(image, images.worktree);
}

/**
 * Builds the project's images. Returns what identifies their content, or
 * undefined when only the images themselves can.
 */
function buildCompose(
  files: readonly string[],
  project: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string[] | undefined {
  const args = [...composeArgs(files), "build"];
  const result = exec("docker", args, { cwd, env, output: "stream" });
  if (!result.ok) throw new Error("docker compose build failed");
  return supportsFixedTimes(cwd)
    ? composeBuildContents(files, project, cwd, env)
    : undefined;
}

function composeImages(images: Images, files: readonly string[]): string[] {
  const dir = join(images.worktree, DEVCONTAINER_DIR);
  const model = composeConfig(files, dir, images.env);
  const refs: string[] = [];
  const built: string[] = [];
  for (const [name, { image, build }] of Object.entries(model.services)) {
    if (build === undefined) {
      if (image === undefined) continue;
      prepareImage(images, image);
      refs.push(image);
      continue;
    }
    built.push(image ?? `${model.name}-${name}`);
    if (images.rebuild) {
      const buildArgs = Object.fromEntries(
        Object.entries(build.args ?? {}).flatMap(([key, value]) =>
          value === null ? [] : [[key, value.replaceAll("$$", "$")]],
        ),
      );
      pullBases(images, () => composeDockerfile(build, dir), buildArgs);
    }
  }
  if (built.length > 0) {
    const contents = buildCompose(files, model.name, dir, images.env);
    if (contents !== undefined) {
      return [...imageContents(refs.toSorted(), dir), ...contents];
    }
  }
  return imageContents([...refs, ...built].toSorted(), dir);
}

/** Builds the Dockerfile that `build.dockerfile`, or the older `dockerFile`, names. */
function dockerfileImage(images: Images): string[] {
  const { worktree, devcontainer, variables } = images;
  const build = record(devcontainer["build"]);
  if (images.rebuild) {
    const file: unknown = build["dockerfile"] ?? devcontainer["dockerFile"];
    const buildArgs = Object.fromEntries(
      Object.entries(record(build["args"])).map(([key, value]) => [
        key,
        substituteVariables(String(value), variables),
      ]),
    );
    if (typeof file === "string") {
      const path = resolve(
        worktree,
        DEVCONTAINER_DIR,
        substituteVariables(file, variables),
      );
      pullBases(images, () => readFileSync(path, "utf8"), buildArgs);
    }
  }
  // This image is only for comparing: `devcontainer up` builds its own.
  const fixed = supportsFixedTimes(worktree);
  const result = runDevcontainer(
    [
      "build",
      "--workspace-folder",
      ".",
      "--image-name",
      images.imageName,
      ...(fixed ? ["--output", FIXED_TIMES_OUTPUT] : []),
    ],
    {
      cwd: worktree,
      env: fixed ? fixedTimesEnv(images.env) : images.env,
      output: "progress",
    },
  );
  if (!result.ok) throw cliError("build", result);
  return imageContents([images.imageName], worktree);
}

/**
 * Builds or fetches the config's images, using the cache, and returns what
 * identifies their content, in order of their names. With `rebuild`, base
 * images are fetched again first.
 */
function buildImages(images: Images): string[] {
  const { devcontainer, composeFiles, variables } = images;
  if (composeFiles !== undefined) return composeImages(images, composeFiles);
  if ("build" in devcontainer || "dockerFile" in devcontainer) {
    return dockerfileImage(images);
  }
  const image = devcontainer["image"];
  if (typeof image !== "string") return [];
  const ref = substituteVariables(image, variables);
  prepareImage(images, ref);
  return imageContents([ref], images.worktree);
}

/** What this machine's Podman needs, or undefined with another engine. `model` is only for Compose. */
function podmanFor(
  { devcontainer = {}, podman }: Config,
  model: ComposeModel | undefined,
  cwd: string,
): PodmanOptions | undefined {
  if (!isPodman(cwd)) return undefined;
  const service =
    model && (model.services[String(devcontainer["service"])] ?? {});
  const engine = {
    platform: process.platform,
    isRootless: () => isRootlessPodman(cwd),
  };
  return podmanOptions(devcontainer, service, engine, podman);
}

/** Throws when a Compose service publishes ports, which is weka's job. Returns the merged Compose files. */
function refuseComposePorts(
  worktree: string,
  files: readonly string[],
  env: NodeJS.ProcessEnv,
): ComposeModel {
  const dir = join(worktree, DEVCONTAINER_DIR);
  mkdirSync(dir, { recursive: true });
  const model: ComposeModel = composeConfig(files, dir, env, {
    allProfiles: true,
  });
  const names = Object.entries(model.services)
    .filter(([, service]) => (service.ports ?? []).length > 0)
    .map(([name]) => name);
  if (names.length === 0) return model;
  throw new Error(
    `these Compose services declare ports: ${names.join(", ")}. weka publishes ports itself, ` +
      `so remove them and list the ports in the "ports" section of ${CONFIG_FILE}.`,
  );
}

const upResultSchema = z.object({
  containerId: z.string(),
  remoteUser: z.string().default("root"),
  remoteWorkspaceFolder: z.string().optional(),
});

/** The container that `devcontainer up` started, and its user, from what it printed. */
function startedContainer(
  output: string,
  cwd: string,
): (InContainer & { workspaceFolder: string | undefined }) | undefined {
  try {
    const { containerId, remoteUser, remoteWorkspaceFolder } =
      upResultSchema.parse(
        JSON.parse(output.trim().split(/\r?\n/).at(-1) ?? ""),
      );
    return {
      id: containerId,
      user: remoteUser,
      cwd,
      workspaceFolder: remoteWorkspaceFolder,
    };
  } catch {
    return undefined;
  }
}

/** Has git in the container trust the workspace, so that the config's commands can use it. */
function trustWorkspace(
  container: InContainer,
  folder: string,
  warn: (text: string) => void,
): void {
  try {
    runScript(container, "0", TRUST_SCRIPT, [trustedPath(folder)]);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warn(`couldn't have git trust ${folder} in the dev container: ${reason}`);
  }
}

/** Sets up shell history, and gives what goes in the shells' startup files for it. */
function prepareHistory(
  container: InContainer,
  warn: (text: string) => void,
): string | undefined {
  try {
    return historyBlock(setUpHistory(container));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warn(
      `couldn't set up shared shell history, so it is lost with the container: ${reason}`,
    );
    return undefined;
  }
}

/** Gives the container the host's git identity, and a way to sign and to use GitHub. */
function prepareGit(
  container: InContainer,
  github: Pick<GitSetUp, "githubToken" | "githubLogin">,
  folder: string,
  warn: (text: string) => void,
): void {
  try {
    const host = hostGit(container.cwd);
    const uid = runScript(container, container.user, "id -u");
    // It becomes part of a script that root runs.
    if (!/^\d+$/.test(uid)) throw new Error(`unexpected user id: ${uid}`);
    const { githubToken, githubLogin } = github;
    const setUp = { host, githubToken, githubLogin, uid, folder };
    runScript(container, "0", gitSetUpScript(setUp));
    startSigner(container.id, container.cwd, "replace", githubLogin);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warn(
      `couldn't set up git, so signing and GitHub may not work in the dev container: ${reason}`,
    );
  }
}

/** Sets up the harnesses in the container, and says how to sign Claude Code in when nothing does. */
function prepareHarnesses(setUp: SetUp): void {
  setUpHarnesses(setUp);
  if (
    !setUp.signedIn &&
    !hasSavedLogin(setUp.id, setUp.cwd) &&
    hasProgram(setUp, "claude")
  ) {
    setUp.warn(TOKEN_HINT);
  }
}

/** Says which variables of the `env` section are left out, because nothing sets them. */
function warnUnset(
  declared: readonly DeclaredVariable[],
  warn: (text: string) => void,
): void {
  for (const { name, fromHost, value } of declared) {
    if (value !== undefined) continue;
    warn(
      name === fromHost
        ? `${name} isn't set on the host, so it isn't set in the dev container`
        : `${fromHost} isn't set on the host, so ${name} isn't set in the dev container`,
    );
  }
}

/** What a command or VS Code gets when it starts in a container. */
export interface Session {
  limits: NetworkLimits;
  /** Options for `devcontainer exec`. */
  options: readonly string[];
  /** What to add to the environment of the dev container CLI or VS Code. */
  env: Readonly<Record<string, string>>;
  /** Whether `env` holds the host's own GitHub login. */
  githubLogin: boolean;
  /** What to add to the environment of `devcontainer exec`, but not of VS Code. */
  execEnv: Readonly<Record<string, string>>;
}

export function sessionFor(config: Config, worktree: string): Session {
  const declared = declaredVariables(config.env, process.env);
  const devcontainer = config.devcontainer ?? {};
  const github = githubHostEnv(devcontainer, declared, worktree);
  return {
    githubLogin: FORWARDED_TOKEN in github,
    limits: {
      hosts: allowedHosts(config.network, devcontainer),
      compose: composeFilesOf(devcontainer) !== undefined,
    },
    options: remoteEnvOptions(declared, "session"),
    env: {
      ...sessionHostEnv(declared),
      ...github,
    },
    execEnv: claudeTokenEnv(
      resolveHarnesses(config.harnesses),
      devcontainer,
      declared,
      process.env,
    ),
  };
}

/** Far longer than it takes, for a container that hangs. */
const SET_UP_TIMEOUT_MS = 60_000;

/**
 * The script that installs the `cli` section's commands, after saying which
 * files are missing. `root` is the worktree's root on the host.
 */
function clisScript(
  { cli: clis = {} }: Config,
  root: string,
  workspaceFolder: string,
  warn: (text: string) => void,
): string {
  for (const [name, path] of Object.entries(clis)) {
    if (existsSync(join(root, path))) continue;
    warn(`${path} doesn't exist, so ${name} won't work in the dev container`);
  }
  return installClisScript(clis, workspaceFolder);
}

/**
 * Runs setUpTerminalsCommand in the target's container, after the script that
 * installs the custom CLIs. Failures only warn.
 */
function setUpTerminals(
  target: Target,
  command: ReturnType<typeof setUpTerminalsCommand>,
  warn: (text: string) => void,
): void {
  const what =
    "couldn't add the worktree's name to VS Code's terminals, or update the commands of the \"cli\" section";
  try {
    const container = ownContainer(target);
    if (container === undefined) throw new Error("the container is gone");
    const stdout = runAsRoot(
      container.id,
      command,
      target.entry.path,
      SET_UP_TIMEOUT_MS,
    );
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
      warn(`in the dev container: ${line}`);
    }
  } catch (error) {
    warn(`${what}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Sets up terminals, custom CLIs, shell history, git and harnesses in the container that
 * `devcontainer up` started. `output` is what it printed. Failures only warn.
 */
function setUpContainer(
  target: Target,
  output: string,
  options: Omit<SetUp, keyof InContainer> & {
    title: string;
    githubToken: boolean;
    githubLogin: boolean;
    /** The script that installs the custom CLIs. */
    installClis: string;
  },
): void {
  const { title, installClis, warn } = options;
  const started = startedContainer(output, target.entry.path);
  if (started === undefined) {
    warn(
      "devcontainer up didn't say which container it started, so shell history, git and the harnesses weren't set up",
    );
  }
  const history = started && prepareHistory(started, warn);
  const { command, input } = setUpTerminalsCommand(
    title,
    worktreeColour(title),
    { history },
  );
  // In one go, because each `docker exec` takes a while.
  setUpTerminals(target, { command, input: `${installClis}${input}` }, warn);
  if (started) {
    prepareGit(started, options, options.folder, warn);
    prepareHarnesses({ ...started, ...options });
  }
}

/**
 * Starts the container, or makes sure that it is ready, limits its network, and
 * then runs the config's commands in it. Returns what `devcontainer up`
 * printed. A container whose network can't be limited is stopped.
 */
function startContainer(
  worktree: string,
  env: NodeJS.ProcessEnv,
  setupEnv: readonly string[],
  limits: NetworkLimits,
  warn: (text: string) => void,
): string {
  const folder = ["--workspace-folder", "."];
  const options = { cwd: worktree, env, output: "progress" } as const;
  const started = runDevcontainer(
    ["up", ...folder, ...setupEnv, "--skip-post-create"],
    options,
  );
  if (!started.ok) throw cliError("up", started);

  const container = startedContainer(started.stdout, worktree);
  if (container === undefined) {
    throw new Error("devcontainer up didn't say which container it started");
  }
  const { id, workspaceFolder } = container;
  try {
    limitNetwork(id, worktree, limits, warn);
  } catch (error) {
    stopContainers([id], worktree);
    throw error;
  }
  if (workspaceFolder !== undefined) {
    trustWorkspace(container, workspaceFolder, warn);
  }
  const commands = runDevcontainer(
    ["run-user-commands", ...folder, "--container-id", id, ...setupEnv],
    options,
  );
  if (!commands.ok) throw cliError("run-user-commands", commands);
  return started.stdout;
}

/** Docker's mount syntax can't have a comma in a path. */
function refuseCommas(path: string, advice: string): void {
  if (path.includes(",")) {
    throw new Error(
      `${path} has a comma in it, which Docker's mount syntax can't express. ${advice}`,
    );
  }
}

/** weka writes the workspaceFolder of a Compose config into a git file, where variables aren't expanded. */
function refuseFolderVariables(
  devcontainer: Readonly<Record<string, unknown>>,
): void {
  const folder = devcontainer["workspaceFolder"];
  if (typeof folder !== "string" || !folder.includes("${")) return;
  throw new Error(
    `the devcontainer section's workspaceFolder can't use variables (${folder}): weka writes it into a git file, where they aren't expanded`,
  );
}

/** The folders that are mounted in the container. Throws when Docker can't mount one. */
function mountedFolders(
  worktree: string,
  repo: string,
): { gitCommonDir: string; gitDir: string; history: string } {
  const gitCommonDir = gitPath(worktree, [
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const gitDir = gitPath(worktree, ["--absolute-git-dir"]);
  const history = historyFolder(repo);
  refuseCommas(history, "Set WEKA_STATE_DIR to another folder.");
  for (const path of [worktree, gitCommonDir, gitDir]) {
    refuseCommas(path, "Move the worktree or the clone.");
  }
  return { gitCommonDir, gitDir, history };
}

function writeSchema(root: string): void {
  try {
    installSchema(root);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`can't write ${LOCAL_SCHEMA_PATH}: ${reason}`, {
      cause: error,
    });
  }
}

/** Reserves a host port for each of `containerPorts`, and warns about those that moved. */
async function mapPorts(
  key: WorktreeKey,
  containerPorts: Readonly<Record<string, number>>,
  running: boolean,
  warn: (text: string) => void,
): Promise<Record<string, PortMapping>> {
  const held = heldPorts(key);
  const hostPorts = await reservePorts(key, containerPorts, {
    recheckHeld: !running,
  });
  const ports: Record<string, PortMapping> = {};
  for (const [name, port] of Object.entries(containerPorts)) {
    const host = hostPorts[name]!;
    ports[name] = { container: port, host };
    // A warning, so it is shown even when a later step fails: the move is already saved.
    const before = held[name];
    if (before !== undefined && before !== host) {
      warn(`${name}: ${before} is in use, now ${host}`);
    }
  }
  return ports;
}

/** Builds or pulls the images, and returns the weka.config label for a container made from them and `generated`. */
function prepareLabel(
  generated: Generated,
  declared: readonly DeclaredVariable[],
  images: Images,
): string {
  const { composeFiles, worktree, env } = images;
  const contents = buildImages(images);
  const resolved =
    composeFiles === undefined
      ? ""
      : composeConfig(composeFiles, join(worktree, DEVCONTAINER_DIR), env).text;
  return `${configHash([
    renderDevcontainer(generated),
    generated.composeOverride ?? "",
    resolved,
    containerHostValues(declared),
  ])}.${configHash(contents)}`;
}

/**
 * Whether `weka shell` and `weka code` leave the container as it is: it is up to
 * date. One that is running with its setup unfinished gets a warning, not an offer
 * to recreate it, because another terminal may be setting it up right now.
 */
function leftAlone(
  onlyIfNeeded: boolean,
  current: Current | undefined,
  label: string,
  rebuild: boolean,
  { label: name }: Entry,
  warn: (text: string) => void,
): boolean {
  if (!onlyIfNeeded || current === undefined) return false;
  const { action } = decideUp(
    { ...current, unfinished: false },
    label,
    rebuild,
  );
  if (action !== "none") return false;
  if (current.unfinished) {
    warn(
      `the dev container for ${name} may be only partly set up. If nothing is setting it up, run 'weka up'.`,
    );
  }
  return true;
}

/** prepareLabel, which puts the generated files back when it fails: `weka shell` and `weka code` may then open the container made with them. */
function labelOrRestore(
  restore: () => void,
  ...args: Parameters<typeof prepareLabel>
): string {
  try {
    return prepareLabel(...args);
  } catch (error) {
    restore();
    throw error;
  }
}

/** Asks whether to recreate a running container. After a no, returns what to say about the one that stays. */
async function askToRecreate(
  context: Context,
  entry: Entry,
  current: Current,
  given: { reason: string; label: string; compose: boolean },
): Promise<string | undefined> {
  const effect = given.compose
    ? "Everything running in it will stop, and Compose recreates the other services whose configuration or image changed."
    : "Everything running in it will stop.";
  const question = `Recreate the dev container for ${entry.label} because ${given.reason}? ${effect}`;
  if (await askYesNo(context, "", question)) return undefined;

  const what = `the dev container for ${entry.label}`;
  const left = current.running ? "was left running" : "was kept";
  const now = decideUp({ ...current, unfinished: false }, given.label, false);
  if (now.action === "recreate") {
    return `${what} is out of date, and ${left}`;
  }
  return current.unfinished
    ? `${what} may be only partly set up, and ${left}`
    : `${what} wasn't rebuilt, and ${left}`;
}

/** Removes the container that a new one replaces. */
function removeReplaced(
  { own, all }: ReturnType<typeof worktreeContainers>,
  worktree: string,
  compose: boolean,
): void {
  // Only weka's own container: `compose up` then recreates just the other
  // services that changed, which keeps their anonymous volumes.
  // Not --remove-existing-container: the CLI finds containers by folder path,
  // so it misses one whose worktree has moved.
  const removed = new Set(own.map((c) => c.id));
  removeContainers([...removed], worktree);
  if (compose) return;
  // A config that no longer uses Compose leaves the old services behind.
  // Stopped, not removed, so their data is kept.
  const left = all.filter((c) => c.running && !removed.has(c.id));
  if (left.length > 0) {
    stopContainers(
      left.map((c) => c.id),
      worktree,
    );
  }
}

/** Runs `start` for a new container. The file `marker` exists until it succeeds. */
function startNew(marker: string, start: () => string): string {
  writeFileSync(marker, "");
  let output: string;
  try {
    output = start();
  } catch (error) {
    if (error instanceof Error) {
      error.message +=
        "\nThe container may be only partly set up. Fix the problem and run 'weka up' again, which starts it afresh.";
    }
    throw error;
  }
  rmSync(marker, { force: true });
  return output;
}

/** What `weka up` prints when it is done. */
function upSummary(
  { label }: Entry,
  decision: UpAction,
  ports: Readonly<Record<string, PortMapping>>,
): string {
  const summary = {
    create: `Created the dev container for ${label}.`,
    start: `Started the dev container for ${label}.`,
    none: `The dev container for ${label} is already running.`,
    recreate:
      decision.action === "recreate"
        ? `Recreated the dev container for ${label} because ${decision.reason}.`
        : "",
  }[decision.action];
  const lines = Object.entries(ports).map(
    ([name, { host, container }]) =>
      `  ${name}: localhost:${host} -> ${container}\n`,
  );
  return `${summary}\n${lines.join("")}`;
}

/**
 * What `weka up` does, and returns what it prints. With `onlyIfNeeded`, a running
 * container that is up to date is left alone. Returns "" when the container is
 * left as it was.
 */
export async function up(
  parsed: Parsed,
  context: Context,
  warn: (text: string) => void,
  { onlyIfNeeded = false } = {},
): Promise<string> {
  const rebuild = parsed.flags.includes("--rebuild");
  const target = findTarget(context, parsed);
  const { entry, key } = target;
  const worktree = entry.path;
  const { config, root } = loadTarget(entry, context);
  const devcontainer = config.devcontainer;
  if (devcontainer === undefined) {
    throw new Error(
      `${join(root, CONFIG_FILE)} has no "devcontainer" section, so there is no dev container to start`,
    );
  }
  const userComposeFiles = composeFilesOf(devcontainer);
  const compose = userComposeFiles !== undefined;
  if (compose) refuseFolderVariables(devcontainer);
  const { gitCommonDir, gitDir, history } = mountedFolders(worktree, key.repo);

  requireTools(["docker"]);
  refuseTrackedFiles(worktree);
  refuseOwnFiles(worktree, key.repo);
  // Before anything gets the name, so that weka rm always finds it.
  addClaim(gitDir, worktree, key.worktree);
  const title = recordedName(entry);
  const project = composeProjectName(key.repo, key.worktree);
  const declared = declaredVariables(config.env, process.env);
  warnUnset(declared, warn);
  const env = { ...projectEnv(project), ...sessionHostEnv(declared) };
  const variables = { localWorkspaceFolder: worktree, env };
  initialize(devcontainer["initializeCommand"], variables, env);
  writeSchema(root);

  const containers = worktreeContainers(key, worktree);
  const container = containers.own[0];
  const model =
    userComposeFiles && refuseComposePorts(worktree, userComposeFiles, env);
  const podman = podmanFor(config, model, worktree);

  const ports = await mapPorts(
    key,
    config.ports ?? {},
    container?.running === true,
    warn,
  );

  const harnesses = resolveHarnesses(config.harnesses);
  const hosts = allowedHosts(config.network, devcontainer);
  const input: GenerateInput = {
    devcontainer,
    repo: key.repo,
    worktree: key.worktree,
    worktreePath: worktree,
    gitCommonDir,
    gitDir,
    ports,
    harnessVolume: harnessVolume(key.repo),
    historyFolder: history,
    limitNetwork: hosts !== undefined,
    podman,
  };
  const remoteEnv = (hostEnv: NodeJS.ProcessEnv): Record<string, string> => ({
    ...harnessEnv(harnesses, devcontainer, declared, hostEnv),
    ...githubEntry(devcontainer, declared),
  });
  const entries = envEntries(declared);
  // Without the session variables, the colour and the choice of host variable
  // for Claude's token, here and so in the label and the images, because none
  // is a reason to recreate a container.
  const generated = generateDevcontainer({
    ...input,
    remoteEnv: remoteEnv({}),
    env: { ...entries, remoteEnv: {} },
  });
  const restoreGenerated = keepGenerated(worktree, generated);
  writeGenerated(worktree, generated);

  const label = labelOrRestore(restoreGenerated, generated, declared, {
    worktree,
    devcontainer,
    composeFiles: userComposeFiles && [
      ...userComposeFiles,
      COMPOSE_OVERRIDE_FILE,
    ],
    imageName: project,
    rebuild,
    env,
    variables,
    warn,
  });

  const setupMarker = join(gitDir, SETUP_MARKER);
  const current: Current | undefined =
    container === undefined
      ? undefined
      : {
          label: container.labels[LABEL_CONFIG],
          running: container.running,
          unfinished: existsSync(setupMarker),
        };
  const decision = decideUp(current, label, rebuild);
  writeGenerated(
    worktree,
    generateDevcontainer({
      ...input,
      remoteEnv: remoteEnv(process.env),
      env: entries,
      configHash: label,
      colour: worktreeColour(title),
    }),
  );

  if (leftAlone(onlyIfNeeded, current, label, rebuild, entry, warn)) return "";

  if (decision.action === "recreate") {
    const { reason } = decision;
    const asks =
      containers.all.some((c) => c.running) && !parsed.flags.includes("--yes");
    const given = { reason, label, compose };
    const kept = asks
      ? await askToRecreate(context, entry, current!, given)
      : undefined;
    if (kept !== undefined) {
      // What runs in the kept container goes by the files it was made with.
      restoreGenerated();
      warn(kept);
      return "";
    }
    removeReplaced(containers, worktree, compose);
  }
  createHarnessVolume(key.repo, worktree);
  createHistoryFolder(history);
  const github = githubHostEnv(devcontainer, declared, worktree);
  const start = (): string =>
    startContainer(
      worktree,
      { ...env, ...github },
      remoteEnvOptions(declared, "setup"),
      { hosts, compose },
      warn,
    );
  const makes = decision.action === "create" || decision.action === "recreate";
  const output = makes ? startNew(setupMarker, start) : start();
  const folder = String(generated.devcontainer["workspaceFolder"]);
  setUpContainer(target, output, {
    title,
    installClis: clisScript(config, root, folder, warn),
    harnesses,
    signedIn: isSignedIn(harnesses, devcontainer, declared, env),
    githubToken: hasGithubToken(devcontainer, declared, github),
    githubLogin: FORWARDED_TOKEN in github,
    folder,
    warn,
  });
  addKnownHosts(worktree, startedContainer(output, worktree)?.id, env, warn);

  return upSummary(entry, decision, ports);
}

export async function upWorktree(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  let warnings = "";
  try {
    const stdout = await up(parsed, context, (text) => {
      warnings += `warning: ${text}\n`;
    });
    return { exitCode: 0, stdout, stderr: warnings };
  } catch (error) {
    return failure("up", error, warnings);
  }
}

/** Prints what the next container would get. It needs no container engine. */
export function envWorktree(parsed: Parsed, context: Context): RunResult {
  try {
    const { entry, key } = findTarget(context, parsed);
    const { config } = loadTarget(entry, context);
    if (config.devcontainer === undefined) {
      return {
        exitCode: 0,
        stdout: `${entry.label} has no "devcontainer" section in its ${CONFIG_FILE}, so no variables are set.\n`,
        stderr: "",
      };
    }
    const held = heldPorts(key);
    const ports = Object.fromEntries(
      Object.entries(config.ports ?? {}).map(([name, container]) => {
        const host = held[name];
        return [name, host === undefined ? { container } : { container, host }];
      }),
    );
    return {
      exitCode: 0,
      stdout: renderVariables(
        declaredVariables(config.env, process.env),
        wekaVariables(ports),
        parsed.flags.includes("--reveal"),
      ),
      stderr: "",
    };
  } catch (error) {
    return failure("env", error);
  }
}

export function downWorktree(parsed: Parsed, context: Context): RunResult {
  try {
    const { repo, entry, key } = findTarget(context, parsed);
    requireTools(["docker"]);
    // The worktree's folder may be gone, and its container still running.
    const cwd = existsSync(entry.path) ? entry.path : repo.primary;
    const containers = worktreeContainers(key, cwd).all;
    const stopped = stopRunning(containers, cwd);
    const stdout =
      containers.length === 0
        ? `${entry.label} has no dev container.\n`
        : !stopped
          ? `The dev container for ${entry.label} is already stopped.\n`
          : `Stopped the dev container for ${entry.label}.\n`;
    return { exitCode: 0, stdout, stderr: "" };
  } catch (error) {
    return failure("down", error);
  }
}
