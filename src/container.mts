import { z } from "zod";

import {
  LABEL_REPO,
  LABEL_WORKTREE,
  composeProjectName,
} from "./devcontainer-config.mts";
import { exec, sleep, type ExecOptions, type ExecResult } from "./exec.mts";
import { shortHash } from "./names.mts";
import type { WorktreeKey } from "./ports.mts";

/** The label Compose puts on every container of a project. */
const LABEL_COMPOSE_PROJECT = "com.docker.compose.project";

/** The label Compose puts on the containers it makes, and not on the images it builds. */
const LABEL_COMPOSE_CONFIG_HASH = "com.docker.compose.config-hash";

export interface Container {
  id: string;
  labels: Record<string, string>;
  running: boolean;
  /** The image's name, as the container was made with it. */
  image: string;
  /** The names of the volumes mounted in it, anonymous ones too. */
  volumes: string[];
}

/** A volume or network that Compose made. */
export interface ComposeResource {
  /** What `docker volume rm` or `docker network rm` takes. */
  id: string;
  name: string;
}

const containersSchema = z.array(
  z.object({
    Id: z.string(),
    State: z.object({ Running: z.boolean() }),
    Config: z.object({
      Labels: z.record(z.string(), z.string()).nullish(),
      Image: z.string().nullish(),
    }),
    Mounts: z
      .array(z.object({ Type: z.string(), Name: z.string().optional() }))
      .nullish(),
  }),
);

/** `docker volume inspect` and `docker network inspect`. Volumes have no Id. */
const resourceSchema = z.object({
  Id: z.string().optional(),
  Name: z.string(),
  Labels: z.record(z.string(), z.string()).nullish(),
});

/** Podman's networks have the same keys in lower case. */
const podmanNetworkSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    labels: z.record(z.string(), z.string()).nullish(),
  })
  .transform(({ id, name, labels }) => ({
    Id: id,
    Name: name,
    Labels: labels,
  }));

const resourcesSchema = z.array(z.union([resourceSchema, podmanNetworkSchema]));

const imagesSchema = z.array(
  z.object({
    RootFS: z.object({ Layers: z.array(z.string()).nullish() }),
    Config: z.unknown(),
  }),
);

const buildSchema = z.looseObject({
  context: z.string().optional(),
  dockerfile: z.string().optional(),
  dockerfile_inline: z.string().optional(),
  args: z.record(z.string(), z.string().nullable()).nullish(),
});

export type ComposeBuild = z.infer<typeof buildSchema>;

const composeModelSchema = z.object({
  name: z.string(),
  services: z
    .record(
      z.string(),
      z.object({
        image: z.string().optional(),
        build: buildSchema.optional(),
        ports: z.array(z.unknown()).nullish(),
        userns_mode: z.string().optional(),
      }),
    )
    .default({}),
});

export type ComposeModel = z.infer<typeof composeModelSchema> & {
  /** What `compose config` printed, for the fingerprint. */
  text: string;
};

/** Throws with the program's own explanation when it failed. */
function succeeded(result: ExecResult, what: string): ExecResult {
  if (result.ok) return result;
  const detail = result.stderr || `exit code ${result.status}`;
  throw new Error(`${what} failed:\n${detail}`);
}

function docker(
  cwd: string,
  args: readonly string[],
  what: string,
  options: Pick<ExecOptions, "env" | "input" | "timeoutMs"> = {},
): string {
  return succeeded(exec("docker", args, { cwd, ...options }), what).stdout;
}

function outputLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.trim() !== "");
}

/**
 * The environment for `docker compose` and the dev container CLI. A
 * COMPOSE_PROJECT_NAME from the shell or a `.env` file beats the override's
 * `name`, and would put worktrees in one project, so weka sets its own.
 */
export function projectEnv(project: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Windows ignores case, so another spelling could win.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "COMPOSE_PROJECT_NAME") delete env[key];
  }
  env["COMPOSE_PROJECT_NAME"] = project;
  return env;
}

/** Runs `command` in a running container as root, with `input` as its stdin, and returns what it printed. */
export function runAsRoot(
  id: string,
  { command, input }: { command: readonly string[]; input: string },
  cwd: string,
  timeoutMs: number,
): string {
  return docker(cwd, ["exec", "-i", "-u", "0", id, ...command], "docker exec", {
    input,
    timeoutMs,
  });
}

/** Every container, running or not, that has all of `labels` (`name=value`). */
function containersWithLabels(
  labels: readonly string[],
  cwd: string,
  options: Pick<ExecOptions, "timeoutMs"> = {},
): Container[] {
  const filters = labels.flatMap((label) => ["--filter", `label=${label}`]);
  // Not JSON, whose keys differ between Docker and Podman.
  const ids = outputLines(
    docker(cwd, ["ps", "-a", "-q", ...filters], "docker ps", options),
  );
  if (ids.length === 0) return [];
  // ps joins labels with commas, so only inspect gives their exact values.
  const inspected = containersSchema.parse(
    JSON.parse(docker(cwd, ["inspect", ...ids], "docker inspect", options)),
  );
  return inspected.map((c) => ({
    id: c.Id,
    labels: c.Config.Labels ?? {},
    running: c.State.Running,
    image: c.Config.Image ?? "",
    volumes: (c.Mounts ?? []).flatMap((mount) =>
      mount.Type === "volume" && mount.Name !== undefined ? [mount.Name] : [],
    ),
  }));
}

/** Every container weka made for any worktree of `repo` (a WorktreeKey's repo). Gives up after `timeoutMs`. */
export function repoContainers(
  repo: string,
  cwd: string,
  timeoutMs: number,
): Container[] {
  const label = shortHash(repo);
  return containersWithLabels([`${LABEL_REPO}=${label}`], cwd, {
    timeoutMs,
  }).filter((c) => c.labels[LABEL_REPO] === label);
}

/** The containers weka made for a worktree: normally none or one. A running one comes first. */
export function findContainers(key: WorktreeKey, cwd: string): Container[] {
  const repo = shortHash(key.repo);
  return containersWithLabels(
    [`${LABEL_REPO}=${repo}`, `${LABEL_WORKTREE}=${key.worktree}`],
    cwd,
  )
    .filter(
      (c) =>
        c.labels[LABEL_REPO] === repo &&
        c.labels[LABEL_WORKTREE] === key.worktree,
    )
    .toSorted((a, b) => Number(b.running) - Number(a.running));
}

/**
 * The Compose project a container belongs to, or undefined. Compose labels the
 * images it builds with their project too, and every container inherits the
 * labels of its image, so the project label alone doesn't make it a member.
 */
export function composeProjectOf(container: Container): string | undefined {
  return LABEL_COMPOSE_CONFIG_HASH in container.labels
    ? container.labels[LABEL_COMPOSE_PROJECT]
    : undefined;
}

/**
 * weka's own containers for a worktree, and `all` of those that belong to it:
 * also the rest of their Compose projects, and of the project weka names after
 * the worktree, whose services can outlive weka's container.
 */
export function worktreeContainers(
  key: WorktreeKey,
  cwd: string,
): { own: Container[]; all: Container[] } {
  const own = findContainers(key, cwd);
  const all = new Map(own.map((c) => [c.id, c]));
  const projects = new Set([
    composeProjectName(key.repo, key.worktree),
    ...own.flatMap((c) => composeProjectOf(c) ?? []),
  ]);
  for (const project of projects) {
    for (const c of containersWithLabels(
      [`${LABEL_COMPOSE_PROJECT}=${project}`],
      cwd,
    )) {
      if (composeProjectOf(c) === project) all.set(c.id, c);
    }
  }
  return { own, all: [...all.values()] };
}

export function stopContainers(ids: readonly string[], cwd: string): void {
  docker(cwd, ["stop", ...ids], "docker stop");
}

/** Stops those of the containers that are running. Returns whether any were. */
export function stopRunning(
  containers: readonly Container[],
  cwd: string,
): boolean {
  const running = containers.filter((c) => c.running).map((c) => c.id);
  if (running.length > 0) stopContainers(running, cwd);
  return running.length > 0;
}

/** Removes the containers, running or not. Their volumes are kept, unless `anonymousVolumes` asks for the anonymous ones to go too. */
export function removeContainers(
  ids: readonly string[],
  cwd: string,
  options: { anonymousVolumes?: boolean } = {},
): void {
  const flags = options.anonymousVolumes ? ["-f", "-v"] : ["-f"];
  docker(cwd, ["rm", ...flags, ...ids], "docker rm");
}

/**
 * The volumes or networks that belong to the Compose project alone. One with a
 * `name` of its own in the Compose file can be shared with other projects, and
 * carries the label of whichever made it first, so only those that Compose
 * named after the project count. External ones have no label.
 */
export function projectResources(
  kind: "volume" | "network",
  project: string,
  cwd: string,
): ComposeResource[] {
  const refs = outputLines(
    docker(
      cwd,
      [
        kind,
        "ls",
        "-q",
        "--filter",
        `label=${LABEL_COMPOSE_PROJECT}=${project}`,
      ],
      `docker ${kind} ls`,
    ),
  );
  if (refs.length === 0) return [];
  const found = resourcesSchema.parse(
    JSON.parse(
      docker(cwd, [kind, "inspect", ...refs], `docker ${kind} inspect`),
    ),
  );
  return found
    .filter(({ Name, Labels }) => {
      const key = Labels?.[`com.docker.compose.${kind}`];
      return (
        Labels?.[LABEL_COMPOSE_PROJECT] === project &&
        key !== undefined &&
        Name === `${project}_${key}`
      );
    })
    .map(({ Id, Name }) => ({ id: Id ?? Name, name: Name }));
}

/**
 * Those of `names` that exist and that Docker made without being given a name.
 * Such a name is 64 hex digits. The label for them is missing on older engines.
 */
export function anonymousVolumes(
  names: readonly string[],
  cwd: string,
): string[] {
  const candidates = [...new Set(names)].filter((name) =>
    /^[0-9a-f]{64}$/.test(name),
  );
  if (candidates.length === 0) return [];
  const all = new Set(
    outputLines(docker(cwd, ["volume", "ls", "-q"], "docker volume ls")),
  );
  return candidates.filter((name) => all.has(name));
}

export function removeResources(
  kind: "volume" | "network",
  ids: readonly string[],
  cwd: string,
): void {
  docker(cwd, [kind, "rm", ...ids], `docker ${kind} rm`);
}

/** An image that the dev container CLI named after a folder, with what it adds for later stages. Podman puts localhost/ first. */
const CLI_IMAGE =
  /^(?:localhost\/)?(vsc-.+-[0-9a-f]{64})(-features)?(-uid)?(:latest)?$/;

/** What Docker says when an image goes while it lists them all. */
const IMAGE_WENT = /content digest sha256:[0-9a-f]{64}: not found/;

/**
 * The lines that `docker image ls` prints. Lists them again when an image went
 * meanwhile, since something else, such as another weka, may be removing its own.
 */
export function listImages(cwd: string, ...args: string[]): string[] {
  for (let retries = 4; ; retries--) {
    const result = exec("docker", ["image", "ls", ...args], { cwd });
    if (result.ok || retries === 0 || !IMAGE_WENT.test(result.stderr)) {
      return outputLines(succeeded(result, "docker image ls").stdout);
    }
    sleep(250);
  }
}

/**
 * The images that were built for one worktree: those named after its Compose
 * project, which weka and Compose both do, and those that the dev container CLI
 * named after its folder, for weka's `own` containers. An image that the
 * Compose file names itself isn't one, since other worktrees may use it.
 */
export function worktreeImages(
  project: string,
  own: readonly Container[],
  cwd: string,
): string[] {
  const stems = new Set(own.flatMap((c) => CLI_IMAGE.exec(c.image)?.[1] ?? []));
  return listImages(cwd, "--format", "{{.Repository}}:{{.Tag}}")
    .filter((ref) => ref.endsWith(":latest"))
    .map((ref) => ref.slice(0, -":latest".length))
    .filter((ref) => {
      // Podman puts one of these before the name of an image that was built
      // locally: the second when Compose built it, with Podman's defaults.
      const name = ref.replace(/^(?:localhost|docker\.io\/library)\//, "");
      return (
        name === project ||
        name.startsWith(`${project}-`) ||
        stems.has(CLI_IMAGE.exec(name)?.[1] ?? "")
      );
    });
}

/** Removes an image by name. Docker refuses while any container uses it. */
export function removeImage(ref: string, cwd: string): void {
  docker(cwd, ["image", "rm", ref], "docker image rm");
}

/**
 * What identifies the content of each image: its layers and its configuration.
 * Not its Id, which changes even when every step of a build came from the cache.
 */
export function imageContents(refs: readonly string[], cwd: string): string[] {
  if (refs.length === 0) return [];
  const images = imagesSchema.parse(
    JSON.parse(
      docker(cwd, ["image", "inspect", ...refs], "docker image inspect"),
    ),
  );
  return images.map((image) =>
    JSON.stringify([image.RootFS.Layers ?? [], image.Config]),
  );
}

/**
 * Makes BuildKit set every time in a new layer to 1970. A layer holds the
 * modified times of the folders that its step wrote to, so without this, a step
 * that runs again with the same input makes a layer with another digest. That
 * happens whenever the build cache is lost.
 *
 * Docker unpacks an image unless told not to, and older versions of BuildKit
 * refuse to do both. The image is only inspected, so it needn't be unpacked.
 */
export const FIXED_TIMES_OUTPUT =
  "type=docker,unpack=false,rewrite-timestamp=true";

/** `env` with the time that FIXED_TIMES_OUTPUT sets. Buildx passes it on to the build. */
export function fixedTimesEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, SOURCE_DATE_EPOCH: "0" };
}

/** Whether the engine can build with FIXED_TIMES_OUTPUT: Docker with Buildx and the containerd image store. */
export function supportsFixedTimes(cwd: string): boolean {
  const info = exec("docker", ["info", "--format", "{{json .DriverStatus}}"], {
    cwd,
  });
  if (!info.ok || !info.stdout.includes("io.containerd.snapshotter")) {
    return false;
  }
  // Podman answers this too, with a version of its own.
  const buildx = exec("docker", ["buildx", "version"], { cwd });
  return buildx.ok && buildx.stdout.startsWith("github.com/docker/buildx");
}

/** What `docker compose build --print` prints: a Buildx bake file. */
const bakeSchema = z.looseObject({
  target: z.record(z.string(), z.looseObject({})),
});

/**
 * What identifies the content of the images that a Compose project builds.
 * Compose has no option for fixed times, and its own images must stay as they
 * are, or it would recreate the services that use them. So this builds copies
 * from the cache, and removes them again. Returns undefined when it can't, such
 * as with a Compose that has no `--print`.
 */
export function composeBuildContents(
  files: readonly string[],
  project: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string[] | undefined {
  const options = { cwd, env: fixedTimesEnv(env) };
  const printed = exec(
    "docker",
    [...composeArgs(files), "build", "--print"],
    options,
  );
  if (!printed.ok) return undefined;
  const bake = bakeSchema.parse(JSON.parse(printed.stdout));
  const refs: string[] = [];
  // Numbered, since a service's name may not be valid in an image's.
  for (const [i, name] of Object.keys(bake.target).toSorted().entries()) {
    // worktreeImages finds these by the project's name.
    const ref = `${project}-weka-${i}`;
    refs.push(ref);
    Object.assign(bake.target[name]!, {
      tags: [ref],
      output: [FIXED_TIMES_OUTPUT],
    });
  }
  // Bake asks before it uses folders outside the current one, or SSH keys.
  // `docker compose build` has already used them.
  const allow = ["--allow", "fs=*", "--allow", "ssh"];
  const built = exec("docker", ["buildx", "bake", "-f", "-", ...allow], {
    ...options,
    input: JSON.stringify(bake),
  });
  if (!built.ok) return undefined;
  const contents = imageContents(refs, cwd);
  // If this fails, `weka rm` still removes them.
  exec("docker", ["image", "rm", ...refs], { cwd });
  return contents;
}

/**
 * Whether `docker` runs Podman. `docker --version` can't tell, since Podman
 * names itself there after its executable. Only Podman's info has a `host`.
 */
export function isPodman(cwd: string): boolean {
  const args = ["info", "--format", "{{json .}}"];
  return (
    "host" in
    z.looseObject({}).parse(JSON.parse(docker(cwd, args, "docker info")))
  );
}

/**
 * Whether Podman runs without root. On Windows, only Podman itself knows whether
 * its machine does.
 */
export function isRootlessPodman(cwd: string): boolean {
  if (process.platform !== "win32") return process.getuid?.() !== 0;
  const format = "{{.Host.Security.Rootless}}";
  const info = exec("docker", ["info", "--format", format], { cwd });
  if (!info.ok) throw new Error(`docker info failed: ${info.stderr}`);
  return info.stdout === "true";
}

/** `compose` followed by a `-f` for each file. */
export function composeArgs(files: readonly string[]): string[] {
  return ["compose", ...files.flatMap((file) => ["-f", file])];
}

/** The merged model of the Compose files, which are relative to `cwd`. */
export function composeConfig(
  files: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: { allProfiles?: boolean } = {},
): ComposeModel {
  const profiles = options.allProfiles ? ["--profile", "*"] : [];
  const text = docker(
    cwd,
    [...composeArgs(files), ...profiles, "config", "--format", "json"],
    "docker compose config",
    { env },
  );
  return { ...composeModelSchema.parse(JSON.parse(text)), text };
}

/** Fetches `ref`, with the output shown live. Returns whether it worked. */
export function pullImage(
  ref: string,
  cwd: string,
  platform?: string,
): boolean {
  const flags = platform === undefined ? [] : ["--platform", platform];
  return exec("docker", ["pull", ...flags, ref], { cwd, output: "stream" }).ok;
}

/** Fetches `ref` unless it is already here. Throws when it can't. */
export function ensureImage(ref: string, cwd: string): void {
  if (exec("docker", ["image", "inspect", ref], { cwd }).ok) return;
  if (!pullImage(ref, cwd)) throw new Error(`couldn't pull the image ${ref}`);
}
