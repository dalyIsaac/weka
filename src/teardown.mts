import { claimOf, otherClaimant, readClaims, type Claim } from "./claims.mts";
import {
  anonymousVolumes,
  composeProjectOf,
  projectResources,
  removeContainers,
  removeImage,
  removeResources,
  stopRunning,
  worktreeContainers,
  worktreeImages,
  type ComposeResource,
  type Container,
} from "./container.mts";
import { composeProjectName } from "./devcontainer-config.mts";
import { canonicalPath } from "./paths.mts";
import type { WorktreeKey } from "./ports.mts";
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
  /** The names of the images built for it. They can be built again. */
  images: string[];
}

export type Lookup = {
  /** The names whose ports go with the worktree. */
  names: string[];
} & (
  | { status: "found"; resources: Resources }
  /** Docker couldn't be read, for `reason`. */
  | { status: "failed"; reason: string }
  /** Docker has things under the worktree's name, but no worktree is known to have made them. */
  | { status: "unclaimed" }
  /** The worktree at `path` uses the same name, so they aren't only this one's to remove. */
  | { status: "shared"; path: string }
);

const NOTHING: Resources = {
  containers: [],
  onlyDevContainer: false,
  inProject: [],
  networks: [],
  volumes: [],
  anonymous: [],
  images: [],
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function read(key: WorktreeKey, cwd: string): Resources {
  const { own, all } = worktreeContainers(key, cwd);
  const project = composeProjectName(key.repo, key.worktree);
  const inProject = all.filter((c) => composeProjectOf(c) === project);
  return {
    containers: all,
    onlyDevContainer: all.length === 1 && own.length === 1,
    inProject: inProject.map((c) => c.id),
    // Also without containers: an earlier removal may have failed half way.
    networks: projectResources("network", project, cwd),
    volumes: projectResources("volume", project, cwd),
    anonymous: anonymousVolumes(
      inProject.flatMap((c) => c.volumes),
      cwd,
    ),
    images: worktreeImages(project, own, cwd),
  };
}

function byId<T extends { id: string }>(items: readonly T[]): T[] {
  return [...new Map(items.map((item) => [item.id, item])).values()];
}

/** Everything in `parts`, once each. */
function merge(parts: readonly Resources[]): Resources {
  const containers = byId(parts.flatMap((p) => p.containers));
  return {
    containers,
    onlyDevContainer:
      containers.length === 1 && parts.some((p) => p.onlyDevContainer),
    inProject: [...new Set(parts.flatMap((p) => p.inProject))],
    networks: byId(parts.flatMap((p) => p.networks)),
    volumes: byId(parts.flatMap((p) => p.volumes)),
    anonymous: [...new Set(parts.flatMap((p) => p.anonymous))],
    images: [...new Set(parts.flatMap((p) => p.images))],
  };
}

/** The ids of everything in `resources` but the images, which hold nothing of the user's. */
function ids(resources: Resources): string[] {
  const { containers, networks, volumes, anonymous } = resources;
  return [
    ...[...containers, ...networks, ...volumes].map((item) => item.id),
    ...anonymous,
  ];
}

/** Whether `now` has anything that `before` hadn't. */
export function hasMore(
  now: Resources | undefined,
  before: Resources | undefined,
): boolean {
  const known = new Set(ids(before ?? NOTHING));
  return ids(now ?? NOTHING).some((id) => !known.has(id));
}

/** Another worktree that has used one of the names in `own`, or undefined. */
function sharerOf(
  claims: readonly Claim[],
  path: string,
  own: Claim | undefined,
): Claim | undefined {
  for (const name of own?.names ?? []) {
    const other = otherClaimant(claims, path, name);
    if (other !== undefined) return other;
  }
  return undefined;
}

/** Whether Docker has anything under `key`, a name that `own` doesn't have. */
function hasUnclaimed(
  key: WorktreeKey,
  cwd: string,
  own: Claim | undefined,
): boolean {
  try {
    return ids(read(key, cwd)).length > 0;
  } catch (error) {
    // Without a claim, weka never made anything for a worktree git knows.
    if (own === undefined || own.names.length > 0) throw error;
    return false;
  }
}

/**
 * Finds what Docker holds for a worktree, under every name the worktree has
 * had. Changes nothing, and never throws.
 */
export function lookUp(primary: string, entry: Entry): Lookup {
  const repo = canonicalPath(primary);
  let names: string[] = [];
  try {
    const claims = readClaims(primary);
    const own = claimOf(claims, entry.path);
    const sharer = sharerOf(claims, entry.path, own);
    if (sharer !== undefined) {
      return { status: "shared", path: sharer.path, names };
    }
    const claimed = own?.names ?? [];
    names = claimed;
    const isOthers =
      otherClaimant(claims, entry.path, entry.slug) !== undefined ||
      slugClashes(entry, listEntries(primary)).length > 0;
    if (!claimed.includes(entry.slug) && !isOthers) {
      if (hasUnclaimed({ repo, worktree: entry.slug }, primary, own)) {
        return { status: "unclaimed", names };
      }
      names = [...claimed, entry.slug];
    }
    return {
      status: "found",
      resources: merge(
        claimed.map((worktree) => read({ repo, worktree }, primary)),
      ),
      names,
    };
  } catch (error) {
    return { status: "failed", reason: errorMessage(error), names };
  }
}

/** The line for the containers, if there are any, with whether they run when `state` is set. */
function describeContainers(resources: Resources, state: boolean): string[] {
  const { containers, onlyDevContainer } = resources;
  if (containers.length === 0) return [];
  const running = containers.filter((c) => c.running).length;
  if (onlyDevContainer) {
    const status = running > 0 ? "running" : "stopped";
    return [`dev container${state ? ` (${status})` : ""}`];
  }
  const s = containers.length === 1 ? "" : "s";
  return [
    `${containers.length} container${s}${state ? ` (${running} running)` : ""}`,
  ];
}

/** One line for each thing that is removed, such as `dev container (running)`. Without `state`, it leaves out what was running. */
export function describeResources(
  resources: Resources,
  options: { state: boolean } = { state: true },
): string[] {
  const { networks, volumes, anonymous, images } = resources;
  const lines = describeContainers(resources, options.state);
  for (const network of networks) lines.push(`network ${network.name}`);
  for (const volume of volumes) lines.push(`volume ${volume.name}`);
  if (anonymous.length > 0) {
    const s = anonymous.length === 1 ? "" : "s";
    lines.push(`${anonymous.length} anonymous volume${s}`);
  }
  for (const image of images) lines.push(`image ${image}`);
  return lines;
}

/** Whether removing these loses data for good. */
export function losesData(resources: Resources): boolean {
  return resources.volumes.length + resources.anonymous.length > 0;
}

/**
 * Stops and removes the containers, then the volumes and networks that only
 * they used. Throws when Docker fails, with the rest left for another try.
 * The images are left to removeImages.
 */
export function tearDown(resources: Resources, cwd: string): void {
  const { containers, networks, volumes } = resources;
  // First, so that programs such as databases can shut down cleanly.
  stopRunning(containers, cwd);

  const inProject = new Set(resources.inProject);
  const others = containers.filter((c) => !inProject.has(c.id));
  if (others.length > 0) {
    removeContainers(
      others.map((c) => c.id),
      cwd,
    );
  }
  if (inProject.size > 0) {
    // Only when the user was told of them.
    removeContainers([...inProject], cwd, {
      anonymousVolumes: resources.anonymous.length > 0,
    });
  }
  // Before the networks: once the containers are gone, another try can't find
  // the anonymous ones. `rm -v` leaves one that Compose carried over from an
  // older container.
  const left = [
    ...anonymousVolumes(resources.anonymous, cwd),
    ...volumes.map((v) => v.id),
  ];
  if (left.length > 0) removeResources("volume", left, cwd);
  if (networks.length > 0) {
    removeResources(
      "network",
      networks.map((n) => n.id),
      cwd,
    );
  }
}

/**
 * Removes the images. One that can't be removed only costs disk space, so it
 * is returned in `left` with Docker's reason, rather than thrown.
 */
export function removeImages(
  images: readonly string[],
  cwd: string,
): { removed: string[]; left: { image: string; reason: string }[] } {
  const removed: string[] = [];
  const left: { image: string; reason: string }[] = [];
  for (const image of images) {
    try {
      removeImage(image, cwd);
      removed.push(image);
    } catch (error) {
      left.push({ image, reason: errorMessage(error) });
    }
  }
  return { removed, left };
}
