import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  LABEL_LOCAL_FOLDER,
  anonymousVolumes,
  composeProjectOf,
  projectResources,
  removeContainers,
  removeResources,
  stopContainers,
  worktreeContainers,
  type ComposeResource,
  type Container,
} from "./container.mts";
import { GITFILE_COPY, composeProjectName } from "./devcontainer-config.mts";
import { git } from "./git.mts";
import { canonicalPath } from "./paths.mts";
import { heldPorts, type WorktreeKey } from "./ports.mts";
import { listEntries, slugClashes, type Entry } from "./worktrees.mts";

/** What Docker holds for a worktree, all of which goes when the worktree does. */
export interface Resources {
  /** weka's own dev container, and any other container of its Compose projects. */
  containers: Container[];
  /** Whether `containers` is just the dev container. */
  onlyDevContainer: boolean;
  /** The ids of those in the worktree's Compose project, whose anonymous volumes go too. */
  inProject: string[];
  networks: ComposeResource[];
  volumes: ComposeResource[];
  anonymous: string[];
}

export type Lookup =
  | { status: "found"; resources: Resources }
  /** Docker couldn't be read, for `reason`. */
  | { status: "failed"; reason: string }
  /** The dev container was made for another folder, `path`, so its data may be another worktree's. */
  | { status: "elsewhere"; path: string }
  /** Another worktree has the same folder name, so they aren't this one's to remove. `path` is that worktree. */
  | { status: "shared"; path: string; exists: boolean };

const NOTHING: Resources = {
  containers: [],
  onlyDevContainer: false,
  inProject: [],
  networks: [],
  volumes: [],
  anonymous: [],
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The worktree's git admin directory, or undefined when it can't be found.
 * Found through the repository when the worktree's folder is missing.
 */
function adminDir(primary: string, entry: Entry): string | undefined {
  if (existsSync(entry.path)) {
    const found = git(entry.path, ["rev-parse", "--absolute-git-dir"]);
    if (found.ok) return resolve(found.stdout);
  }
  const common = git(primary, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (!common.ok) return undefined;
  const parent = join(resolve(common.stdout), "worktrees");
  const wanted = canonicalPath(entry.path);
  try {
    return readdirSync(parent)
      .map((name) => join(parent, name))
      .find((dir) => {
        const file = join(dir, "gitdir");
        if (!existsSync(file)) return false;
        // Relative to the admin directory with git's worktree.useRelativePaths.
        const gitfile = resolve(dir, readFileSync(file, "utf8").trim());
        return canonicalPath(dirname(gitfile)) === wanted;
      });
  } catch {
    return undefined;
  }
}

/** Whether `weka up` may have run for the worktree. True when that can't be told. */
function hasTrace(primary: string, entry: Entry, key: WorktreeKey): boolean {
  const dir = adminDir(primary, entry);
  if (dir === undefined || existsSync(join(dir, GITFILE_COPY))) return true;
  try {
    return Object.keys(heldPorts(key)).length > 0;
  } catch {
    // An unreadable registry says nothing, and `up` writes the git file before
    // it makes a container.
    return false;
  }
}

/**
 * The folder that one of `own` was made for, when that isn't the worktree's.
 * weka finds containers by folder name, so after `git worktree move` another
 * worktree with the old name would get the moved one's container.
 */
function madeFor(own: readonly Container[], entry: Entry): string | undefined {
  const path = canonicalPath(entry.path);
  return own
    .flatMap((c) => c.labels[LABEL_LOCAL_FOLDER] ?? [])
    .find((folder) => canonicalPath(folder) !== path);
}

function read(
  key: WorktreeKey,
  cwd: string,
): { own: Container[]; resources: Resources } {
  const { own, all } = worktreeContainers(key, cwd);
  const project = composeProjectName(key.repo, key.worktree);
  const inProject = all.filter((c) => composeProjectOf(c) === project);
  // Also without containers: an earlier removal may have failed half way.
  const volumes = projectResources("volume", project, cwd);
  const networks = projectResources("network", project, cwd);
  const resources = {
    containers: all,
    onlyDevContainer: all.length === 1 && own.length === 1,
    inProject: inProject.map((c) => c.id),
    networks,
    volumes,
    anonymous: anonymousVolumes(
      inProject.flatMap((c) => c.volumes),
      cwd,
    ),
  };
  return { own, resources };
}

/** Finds what Docker holds for a worktree. Changes nothing, and never throws. */
export function lookUp(primary: string, entry: Entry): Lookup {
  const key = { repo: canonicalPath(primary), worktree: entry.slug };
  const [clash] = slugClashes(entry, listEntries(primary));
  let own: Container[];
  let resources: Resources;
  try {
    ({ own, resources } = read(key, primary));
  } catch (error) {
    if (clash !== undefined) {
      return { status: "shared", path: clash.path, exists: false };
    }
    return hasTrace(primary, entry, key)
      ? { status: "failed", reason: errorMessage(error) }
      : { status: "found", resources: NOTHING };
  }
  if (clash !== undefined) {
    return {
      status: "shared",
      path: clash.path,
      exists: describeResources(resources).length > 0,
    };
  }
  const folder = madeFor(own, entry);
  return folder === undefined
    ? { status: "found", resources }
    : { status: "elsewhere", path: folder };
}

/** One line for each thing that is removed, such as `dev container (running)`. Without `state`, it leaves out what was running. */
export function describeResources(
  resources: Resources,
  options: { state: boolean } = { state: true },
): string[] {
  const { containers, networks, volumes, anonymous } = resources;
  const lines: string[] = [];
  const running = containers.filter((c) => c.running).length;
  if (resources.onlyDevContainer) {
    const state = ` (${running > 0 ? "running" : "stopped"})`;
    lines.push(`dev container${options.state ? state : ""}`);
  } else if (containers.length > 0) {
    const s = containers.length === 1 ? "" : "s";
    const state = ` (${running} running)`;
    lines.push(
      `${containers.length} container${s}${options.state ? state : ""}`,
    );
  }
  for (const network of networks) lines.push(`network ${network.name}`);
  for (const volume of volumes) lines.push(`volume ${volume.name}`);
  if (anonymous.length > 0) {
    const s = anonymous.length === 1 ? "" : "s";
    lines.push(`${anonymous.length} anonymous volume${s}`);
  }
  return lines;
}

/** Whether removing these loses data for good. */
export function losesData(resources: Resources): boolean {
  return resources.volumes.length + resources.anonymous.length > 0;
}

/**
 * Stops and removes the containers, then the networks and volumes that only
 * they used. Throws when Docker fails, with the rest left for another try.
 */
export function tearDown(resources: Resources, cwd: string): void {
  const { containers, networks, volumes } = resources;
  const running = containers.filter((c) => c.running).map((c) => c.id);
  // First, so that programs such as databases can shut down cleanly.
  if (running.length > 0) stopContainers(running, cwd);

  const inProject = new Set(resources.inProject);
  const others = containers.filter((c) => !inProject.has(c.id));
  if (others.length > 0) {
    removeContainers(
      others.map((c) => c.id),
      cwd,
    );
  }
  if (inProject.size > 0) {
    removeContainers([...inProject], cwd, { anonymousVolumes: true });
  }
  if (networks.length > 0) {
    removeResources(
      "network",
      networks.map((n) => n.id),
      cwd,
    );
  }
  // `rm -v` leaves an anonymous volume that Compose carried over from an older container.
  const left = [
    ...volumes.map((v) => v.id),
    ...anonymousVolumes(resources.anonymous, cwd),
  ];
  if (left.length > 0) removeResources("volume", left, cwd);
}
