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
  renderDevcontainer,
  type GenerateInput,
  type Generated,
  type PodmanOptions,
  type PortMapping,
} from "./devcontainer-config.mts";
import { runScript, type InContainer } from "./container-links.mts";
import { gitSetUpScript, hostGit } from "./git-settings.mts";
import { githubEntry, githubHostEnv, hasGithubToken } from "./github.mts";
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
  setUpHarnesses,
  type SetUp,
} from "./harness-files.mts";
import {
  claudeIsSignedIn,
  harnessEnv,
  resolveHarnesses,
} from "./harnesses.mts";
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

/** A weka.config label value: the hash of the configuration, then that of the built images. */
const FINGERPRINT = /^([0-9a-f]{16})\.([0-9a-f]{16})$/;

/**
 * Decides what to do with a worktree's container, given its weka.config label
 * and `label`, the fingerprint of what would be made now. `unfinished` says that
 * the container's setup never completed.
 */
export function decideUp(
  container:
    | { label: string | undefined; running: boolean; unfinished: boolean }
    | undefined,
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

function primaryRefusal(path: string): Error {
  return new Error(
    `${path} is the primary clone, and weka runs dev containers only in worktrees. Create one with 'weka new <branch>'.`,
  );
}

/** The worktree chosen in a prompt or named by the argument, or else the one containing the current folder. */
export function findTarget(context: Context, parsed: Parsed): Target {
  const input = parsed.positionals[0];
  const repo = locate(context);
  if (typeof repo === "string") throw new Error(repo.replace(/^weka: /, ""));

  let entry: Entry | undefined;
  if (input === undefined) {
    entry = containing(repo.cwd, listEntries(repo.primary));
    // askForMissing has already asked, or failed.
    if (entry === undefined) throw new Error("pass a branch or name");
  } else {
    entry = resolveEntry(repo.primary, input, parsed.worktree);
    if (entry === undefined) {
      const primary = primaryNamed(repo.primary, input);
      if (primary !== undefined) throw primaryRefusal(primary.path);
      throw new Error(`no worktree named ${input}`);
    }
  }
  const [clash] = slugClashes(entry, listEntries(repo.primary));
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
  if (holder !== undefined) {
    throw new Error(
      `the dev container called ${entry.slug} belongs to ${holder.path}, which had this folder name before. Rename ${entry.path} with 'git worktree move'.`,
    );
  }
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

/**
 * Runs the config's initializeCommand on the host. The dev container CLI only
 * runs it in `up`, but Compose and the build may need what it creates.
 */
function initialize(
  command: unknown,
  variables: LocalVariables,
  env: NodeJS.ProcessEnv,
): void {
  if (command === undefined) return;
  const cwd = variables.localWorkspaceFolder;
  const substitute = (text: string): string =>
    substituteVariables(text, variables);
  const commands: [string, unknown][] =
    typeof command === "object" && command !== null && !Array.isArray(command)
      ? Object.entries(command).map(([name, value]) => [
          `initializeCommand '${name}'`,
          value,
        ])
      : [["initializeCommand", command]];
  for (const [what, value] of commands) {
    // The dev container CLI skips empty commands too.
    if (value === "" || (Array.isArray(value) && value.length === 0)) continue;
    let result: ExecResult;
    if (typeof value === "string") {
      result = execShell(substitute(value), { cwd, env });
    } else if (
      Array.isArray(value) &&
      value.every((part) => typeof part === "string")
    ) {
      const [program = "", ...args] = value.map(substitute);
      // As the CLI does on Windows, so `scripts/init` names the same file.
      const path =
        process.platform === "win32" ? program.replaceAll("/", "\\") : program;
      result = exec(path, args, { cwd, env, output: "stream" });
    } else {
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

/**
 * What the dev container's Compose service needs with Podman on Linux, or
 * undefined with another engine. The user's own `userns_mode` wins. Podman has
 * keep-id only without root, and it would lock a root user out of the workspace.
 */
function podmanOptions(
  model: ComposeModel,
  devcontainer: Readonly<Record<string, unknown>>,
  cwd: string,
): PodmanOptions | undefined {
  if (process.platform !== "linux" || !isPodman(cwd)) return undefined;
  const service = model.services[String(devcontainer["service"])];
  const user = devcontainer["remoteUser"] ?? devcontainer["containerUser"];
  const isRoot = user === undefined || user === "root" || user === "0";
  return {
    keepId:
      !isRoot && process.getuid?.() !== 0 && service?.userns_mode === undefined,
  };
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
});

/** The container that `devcontainer up` started, and its user, from what it printed. */
function startedContainer(
  output: string,
  cwd: string,
): InContainer | undefined {
  try {
    const { containerId, remoteUser } = upResultSchema.parse(
      JSON.parse(output.trim().split(/\r?\n/).at(-1) ?? ""),
    );
    return { id: containerId, user: remoteUser, cwd };
  } catch {
    return undefined;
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
  githubToken: boolean,
  warn: (text: string) => void,
): void {
  try {
    const host = hostGit(container.cwd);
    const uid = runScript(container, container.user, "id -u");
    // It becomes part of a script that root runs.
    if (!/^\d+$/.test(uid)) throw new Error(`unexpected user id: ${uid}`);
    runScript(container, "0", gitSetUpScript({ host, githubToken, uid }));
    startSigner(container.id, container.cwd, "replace");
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
}

export function sessionFor(config: Config, worktree: string): Session {
  const declared = declaredVariables(config.env, process.env);
  const devcontainer = config.devcontainer ?? {};
  return {
    limits: {
      hosts: allowedHosts(config.network, devcontainer),
      compose: composeFilesOf(devcontainer) !== undefined,
    },
    options: remoteEnvOptions(declared, "session"),
    env: {
      ...sessionHostEnv(declared),
      ...githubHostEnv(devcontainer, declared, worktree),
    },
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
    prepareGit(started, options.githubToken, warn);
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

  const id = startedContainer(started.stdout, worktree)?.id;
  if (id === undefined) {
    throw new Error("devcontainer up didn't say which container it started");
  }
  try {
    limitNetwork(id, worktree, limits, warn);
  } catch (error) {
    stopContainers([id], worktree);
    throw error;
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

export async function up(
  parsed: Parsed,
  context: Context,
  warn: (text: string) => void,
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
  const workspaceFolder = devcontainer["workspaceFolder"];
  if (
    userComposeFiles !== undefined &&
    typeof workspaceFolder === "string" &&
    workspaceFolder.includes("${")
  ) {
    throw new Error(
      `the devcontainer section's workspaceFolder can't use variables (${workspaceFolder}): weka writes it into a git file, where they aren't expanded`,
    );
  }

  const gitCommonDir = gitPath(worktree, [
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const gitDir = gitPath(worktree, ["--absolute-git-dir"]);
  const history = historyFolder(key.repo);
  refuseCommas(history, "Set WEKA_STATE_DIR to another folder.");
  for (const path of [worktree, gitCommonDir, gitDir]) {
    refuseCommas(path, "Move the worktree or the clone.");
  }

  requireTools(["docker"]);
  refuseTrackedFiles(worktree);
  // Before anything gets the name, so that weka rm always finds it.
  addClaim(gitDir, worktree, key.worktree);
  const title = recordedName(entry);
  const project = composeProjectName(key.repo, key.worktree);
  const declared = declaredVariables(config.env, process.env);
  warnUnset(declared, warn);
  const env = { ...projectEnv(project), ...sessionHostEnv(declared) };
  const variables = { localWorkspaceFolder: worktree, env };
  initialize(devcontainer["initializeCommand"], variables, env);
  try {
    installSchema(root);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`can't write ${LOCAL_SCHEMA_PATH}: ${reason}`, {
      cause: error,
    });
  }

  const { own, all } = worktreeContainers(key, worktree);
  const container = own[0];
  let podman: PodmanOptions | undefined;
  if (userComposeFiles !== undefined) {
    const model = refuseComposePorts(worktree, userComposeFiles, env);
    podman = podmanOptions(model, devcontainer, worktree);
  }

  const containerPorts = config.ports ?? {};
  const held = heldPorts(key);
  const hostPorts = await reservePorts(key, containerPorts, {
    recheckHeld: container?.running !== true,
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
    remoteEnv: {
      ...harnessEnv(harnesses, devcontainer, declared),
      ...githubEntry(devcontainer, declared),
    },
    harnessVolume: harnessVolume(key.repo),
    historyFolder: history,
    limitNetwork: hosts !== undefined,
    podman,
  };
  const entries = envEntries(declared);
  // Without the session variables and the colour, here and so in the label and
  // the images, because neither is a reason to recreate a container.
  const generated = generateDevcontainer({
    ...input,
    env: { ...entries, remoteEnv: {} },
  });
  writeGenerated(worktree, generated);

  const composeFiles =
    userComposeFiles === undefined
      ? undefined
      : [...userComposeFiles, COMPOSE_OVERRIDE_FILE];
  const images = buildImages({
    worktree,
    devcontainer,
    composeFiles,
    imageName: project,
    rebuild,
    env,
    variables,
    warn,
  });
  const resolved =
    composeFiles === undefined
      ? ""
      : composeConfig(composeFiles, join(worktree, DEVCONTAINER_DIR), env).text;
  const label = `${configHash([
    renderDevcontainer(generated),
    generated.composeOverride ?? "",
    resolved,
    containerHostValues(declared),
  ])}.${configHash(images)}`;

  const setupMarker = join(gitDir, SETUP_MARKER);
  const current =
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
      env: entries,
      configHash: label,
      colour: worktreeColour(title),
    }),
  );

  if (decision.action === "recreate" && all.some((c) => c.running)) {
    const effect =
      userComposeFiles === undefined
        ? "Everything running in it will stop."
        : "Everything running in it will stop, and Compose recreates the other services whose configuration or image changed.";
    const question = `Recreate the dev container for ${entry.label} because ${decision.reason}? ${effect}`;
    if (
      !parsed.flags.includes("--yes") &&
      !(await askYesNo(context, "", question))
    ) {
      const outOfDate =
        decideUp({ ...current!, unfinished: false }, label, false).action ===
        "recreate";
      warn(
        !outOfDate && current?.unfinished
          ? `the dev container for ${entry.label} may be only partly set up, and was left running`
          : outOfDate
            ? `the dev container for ${entry.label} is out of date, and was left running`
            : `the dev container for ${entry.label} wasn't rebuilt, and was left running`,
      );
      return "";
    }
  }

  if (decision.action === "recreate") {
    // Only weka's own container: `compose up` then recreates just the other
    // services that changed, which keeps their anonymous volumes.
    // Not --remove-existing-container: the CLI finds containers by folder path,
    // so it misses one whose worktree has moved.
    removeContainers(
      own.map((c) => c.id),
      worktree,
    );
    // A config that no longer uses Compose leaves the old services behind.
    // Stopped, not removed, so their data is kept.
    const removed = new Set(own.map((c) => c.id));
    const left = all.filter((c) => c.running && !removed.has(c.id));
    if (userComposeFiles === undefined && left.length > 0) {
      stopContainers(
        left.map((c) => c.id),
        worktree,
      );
    }
  }
  const compose = userComposeFiles !== undefined;
  createHarnessVolume(key.repo, worktree);
  createHistoryFolder(history);
  const makes = decision.action === "create" || decision.action === "recreate";
  if (makes) writeFileSync(setupMarker, "");
  const github = githubHostEnv(devcontainer, declared, worktree);
  let output: string;
  try {
    output = startContainer(
      worktree,
      { ...env, ...github },
      remoteEnvOptions(declared, "setup"),
      { hosts, compose },
      warn,
    );
  } catch (error) {
    if (makes && error instanceof Error) {
      error.message +=
        "\nThe container may be only partly set up. Fix the problem and run 'weka up' again, which starts it afresh.";
    }
    throw error;
  }
  if (makes) rmSync(setupMarker, { force: true });
  const folder = String(generated.devcontainer["workspaceFolder"]);
  setUpContainer(target, output, {
    title,
    installClis: clisScript(config, root, folder, warn),
    harnesses,
    signedIn: claudeIsSignedIn(harnesses, devcontainer, declared, env),
    githubToken: hasGithubToken(devcontainer, declared, github),
    warn,
  });

  const summary = {
    create: `Created the dev container for ${entry.label}.`,
    start: `Started the dev container for ${entry.label}.`,
    none: `The dev container for ${entry.label} is already running.`,
    recreate:
      decision.action === "recreate"
        ? `Recreated the dev container for ${entry.label} because ${decision.reason}.`
        : "",
  }[decision.action];
  const lines = [summary];
  for (const [name, mapping] of Object.entries(ports)) {
    lines.push(`  ${name}: localhost:${mapping.host} -> ${mapping.container}`);
  }
  return `${lines.join("\n")}\n`;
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
