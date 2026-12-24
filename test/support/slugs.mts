import { pickSlug } from "../../src/worktrees.mts";

/** The slug that weka picks for each distinct name, when worktrees are made in this order. */
export function pickSlugs(names: readonly string[]): Map<string, string> {
  const slugs = new Map<string, string>();
  for (const name of new Set(names)) {
    slugs.set(name, pickSlug(name, [...slugs.values()]));
  }
  return slugs;
}
