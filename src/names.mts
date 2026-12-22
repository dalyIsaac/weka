import { createHash } from "node:crypto";

/** The longest slug returned, so that folder and container names stay short. */
const MAX_LENGTH = 60;

/** Used when a name leaves nothing once its unsafe characters are removed. */
const FALLBACK = "worktree";

/** Prefix that makes a name safe where the bare name isn't. */
const PREFIX = "wt-";

/** Windows device names, which can't be used as a file name even with an extension. */
const RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

/** Removes trailing `-` and `.`, which Windows and Docker don't allow at the end of a name. */
function trimTail(text: string): string {
  return text.replace(/[-.]+$/, "");
}

/**
 * Turns a branch or worktree name into a folder and container name.
 * The same input always gives the same output.
 */
export function slugify(name: string): string {
  let slug = name
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, MAX_LENGTH);
  slug = trimTail(slug);
  if (slug === "") return FALLBACK;

  // Docker container names must start with a letter or digit.
  if (!/^[A-Za-z0-9]/.test(slug) || RESERVED.test(slug)) {
    slug = trimTail(`${PREFIX}${slug}`.slice(0, MAX_LENGTH));
  }
  return slug;
}

/**
 * What the names of two worktrees' folders have in common when their containers
 * and Compose projects would get the same name.
 */
export function nameKey(slug: string): string {
  return slugify(slug).toLowerCase();
}

/** The first six hex characters of the SHA-256 hash of `name`. */
export function shortHash(name: string): string {
  return createHash("sha256").update(name, "utf8").digest("hex").slice(0, 6);
}

/**
 * Gives each distinct name a unique slug. Names are handled in sorted order,
 * so the same set of names always gives the same mapping. Slugs are compared
 * case-insensitively, because Windows and macOS folders are case-insensitive.
 */
export function assignSlugs(names: readonly string[]): Map<string, string> {
  const used = new Set<string>();
  const result = new Map<string, string>();

  for (const name of [...new Set(names)].toSorted()) {
    const base = slugify(name);
    let slug = base;
    if (used.has(slug.toLowerCase())) {
      const suffix = `-${shortHash(name)}`;
      slug = `${trimTail(base.slice(0, MAX_LENGTH - suffix.length))}${suffix}`;
    }
    // A hash collision is very unlikely, but a counter guarantees uniqueness.
    for (let n = 2; used.has(slug.toLowerCase()); n++) {
      const suffix = `-${n}`;
      slug = `${trimTail(base.slice(0, MAX_LENGTH - suffix.length))}${suffix}`;
    }
    used.add(slug.toLowerCase());
    result.set(name, slug);
  }
  return result;
}

/**
 * Finds the entry for `input`: an exact match on the original name first,
 * then an exact match on the slug.
 */
export function resolveName(
  input: string,
  entries: readonly { name: string; slug: string }[],
): { name: string; slug: string } | undefined {
  return (
    entries.find((entry) => entry.name === input) ??
    entries.find((entry) => entry.slug === input)
  );
}
