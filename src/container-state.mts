import { claimOf, otherClaimant, readClaims } from "./claims.mts";
import { repoContainers, type Container } from "./container.mts";
import { LABEL_WORKTREE } from "./devcontainer-config.mts";
import { canonicalPath } from "./paths.mts";
import { slugClashes, type Entry } from "./worktrees.mts";

export type ContainerState = "running" | "stopped" | "none" | "unknown";

/** How long to wait for each Docker command. */
const TIMEOUT_MS = 10_000;

export interface ContainerStates {
  of(entry: Pick<Entry, "slug" | "path">): ContainerState;
  /** Whether weka can't tell which worktree a container or port with this folder name belongs to. */
  isShared(entry: Pick<Entry, "slug" | "path">): boolean;
  /** Why the containers couldn't be read. Every state is then `unknown`. */
  error: string | undefined;
}

/** The state of the dev container of each of `entries`, the worktrees of `primary`, and of the primary clone. Never throws because of Docker. */
export function containerStates(
  primary: string,
  entries: readonly Entry[],
): ContainerStates {
  const claims = readClaims(primary);
  let containers: Container[] | undefined = [];
  let problem: string | undefined;
  const root = canonicalPath(primary);
  const isPrimary = (path: string): boolean => canonicalPath(path) === root;
  // weka claims a name for the primary clone before it makes anything for it.
  const primaryUsed = claimOf(claims, primary) !== undefined;
  // So without worktrees or that claim, there is no need for Docker.
  if (entries.length > 0 || primaryUsed) {
    try {
      containers = repoContainers(root, primary, TIMEOUT_MS);
    } catch (error) {
      containers = undefined;
      problem = error instanceof Error ? error.message : String(error);
    }
  }
  const isShared: ContainerStates["isShared"] = ({ slug, path }) =>
    // Only claims say whether the primary clone has used a name.
    (!isPrimary(path) && slugClashes({ slug, path }, entries).length > 0) ||
    otherClaimant(claims, path, slug) !== undefined;
  return {
    isShared,
    of(entry) {
      if (!primaryUsed && isPrimary(entry.path)) return "none";
      if (containers === undefined || isShared(entry)) return "unknown";
      const own = containers.filter(
        (c) => c.labels[LABEL_WORKTREE] === entry.slug,
      );
      if (own.length === 0) return "none";
      return own.some((c) => c.running) ? "running" : "stopped";
    },
    error: problem,
  };
}
