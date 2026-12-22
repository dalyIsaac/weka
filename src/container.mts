import { z } from "zod";

import {
  LABEL_REPO,
  LABEL_WORKTREE,
  composeProjectName,
} from "./devcontainer-config.mts";
import { exec, type ExecResult } from "./exec.mts";
import { shortHash } from "./names.mts";
import type { WorktreeKey } from "./ports.mts";

/** The label Compose puts on every container of a project. */
export const LABEL_COMPOSE_PROJECT = "com.docker.compose.project";

export interface Container {
  id: string;
  labels: Record<string, string>;
  running: boolean;
}

const psLineSchema = z.object({ ID: z.string() });

const containersSchema = z.array(
  z.object({
    Id: z.string(),
    State: z.object({ Running: z.boolean() }),
    Config: z.object({
      Labels: z.record(z.string(), z.string()).nullish(),
    }),
  }),
);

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
  env?: NodeJS.ProcessEnv,
): string {
  return succeeded(exec("docker", args, { cwd, env }), what).stdout;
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

/** Every container, running or not, that has all of `labels` (`name=value`). */
function containersWithLabels(
  labels: readonly string[],
  cwd: string,
): Container[] {
  const filters = labels.flatMap((label) => ["--filter", `label=${label}`]);
  const ids = docker(
    cwd,
    ["ps", "-a", ...filters, "--format", "{{json .}}"],
    "docker ps",
  )
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => psLineSchema.parse(JSON.parse(line)).ID);
  if (ids.length === 0) return [];
  // ps joins labels with commas, so only inspect gives their exact values.
  const inspected = containersSchema.parse(
    JSON.parse(docker(cwd, ["inspect", ...ids], "docker inspect")),
  );
  return inspected.map((c) => ({
    id: c.Id,
    labels: c.Config.Labels ?? {},
    running: c.State.Running,
  }));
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
    ...own.flatMap((c) => c.labels[LABEL_COMPOSE_PROJECT] ?? []),
  ]);
  for (const project of projects) {
    for (const c of containersWithLabels(
      [`${LABEL_COMPOSE_PROJECT}=${project}`],
      cwd,
    )) {
      all.set(c.id, c);
    }
  }
  return { own, all: [...all.values()] };
}

export function stopContainers(ids: readonly string[], cwd: string): void {
  docker(cwd, ["stop", ...ids], "docker stop");
}

/** Removes the containers, running or not. Their volumes are kept. */
export function removeContainers(ids: readonly string[], cwd: string): void {
  docker(cwd, ["rm", "-f", ...ids], "docker rm");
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
    env,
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
