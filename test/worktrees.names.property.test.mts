import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { after, before, describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { pathCommand } from "../src/folder-commands.mts";
import {
  createWorktree,
  resolveEntry,
  type CreateResult,
  type Entry,
} from "../src/worktrees.mts";
import { branchName } from "./support/generators.mts";
import { isolatedGitEnv } from "./support/git-env.mts";
import {
  createRepoTemplate,
  type RepoTemplate,
} from "./support/repo-template.mts";
import { withTempDir } from "./support/temp.mts";

// Each case builds real repositories, so these run few cases,
// and Hegel's too-slow health check is off.
const CASES = {
  testCases: 12,
  suppressHealthCheck: [hegel.HealthCheck.TooSlow],
};

// src/git.mts spawns git with process.env, so the isolated settings go there too.
// node --test runs each test file in its own process, so this doesn't leak.
Object.assign(process.env, isolatedGitEnv());

let template: RepoTemplate;

before(() => {
  template = createRepoTemplate();
});

after(() => {
  template.dispose();
});

function real(path: string): string {
  return realpathSync.native(path);
}

function created(result: CreateResult): Extract<CreateResult, { ok: true }> {
  if (!result.ok) throw new Error(result.error);
  return result;
}

/** Whether `git check-ref-format --branch` accepts `name` as a branch name. */
function isValidBranch(name: string): boolean {
  const result = spawnSync("git", ["check-ref-format", "--branch", name], {
    encoding: "utf8",
    env: isolatedGitEnv(),
  });
  return result.status === 0;
}

/** A branch such as `x/y`, whose slug `x-y` is also a valid branch name. */
const slashedName = (): gs.PrintableGenerator<string> =>
  gs.fromRegex("[a-z][a-z0-9]{0,5}/[a-z][a-z0-9]{0,5}", { fullmatch: true });

/**
 * One to four distinct valid branch names. None is `main` or `HEAD`, and none is
 * a folder of another (git can't hold both `a` and `a/b`). Often includes a
 * slash name and its slug-collision twin, such as `x/y` and `x-y`.
 */
function drawNames(tc: hegel.TestCase): string[] {
  const names = tc.draw(
    gs.arrays(branchName(), { minSize: 1, maxSize: 4, unique: true }),
  );
  if (tc.draw(gs.booleans())) {
    const slashed = tc.draw(slashedName());
    const twin = slashed.replace("/", "-");
    const head = slashed.split("/")[0] ?? "";
    const clashes = names.some(
      (name) => name === slashed || name === twin || name === head,
    );
    if (!clashes) names.push(slashed, twin);
  }
  tc.assume(!names.includes("main") && !names.includes("HEAD"));
  tc.assume(names.every((a) => names.every((b) => !b.startsWith(`${a}/`))));
  tc.assume(names.every(isValidBranch));
  return names;
}

/** Creates one worktree per name in `clone`, in the given order, and returns the entries. */
function populate(clone: string, worktrees: string, names: string[]): Entry[] {
  return names.map(
    (name) => created(createWorktree(clone, worktrees, name)).entry,
  );
}

/**
 * True when another entry's name is exactly this entry's slug. The name match
 * wins there, by design, so the slug can't be expected to resolve to this entry.
 */
function slugIsShadowed(entry: Entry, entries: Entry[]): boolean {
  return entries.some((other) => other !== entry && other.name === entry.slug);
}

describe("every command accepts the name and the slug", () => {
  it("resolves both to the same worktree, with distinct folder names", () => {
    hegel.test((tc) => {
      const names = drawNames(tc);
      const label = JSON.stringify(names);

      // Creation order must not matter, so check both the given order and the reverse.
      for (const order of [names, names.toReversed()]) {
        withTempDir((base) => {
          const { clone } = template.cloneTemplate(join(base, "main"));
          const worktrees = join(base, "worktrees");
          const entries = populate(clone, worktrees, order);
          const orderLabel = `${label} created as ${JSON.stringify(order)}`;

          const lowered = entries.map((entry) => entry.slug.toLowerCase());
          assert.equal(new Set(lowered).size, lowered.length, orderLabel);

          for (const entry of entries) {
            const byName = resolveEntry(clone, entry.name);
            assert.ok(byName, `${orderLabel}: no entry for name ${entry.name}`);
            assert.equal(real(byName.path), real(entry.path), orderLabel);
            assert.equal(basename(entry.path), entry.slug, orderLabel);

            if (!slugIsShadowed(entry, entries)) {
              const bySlug = resolveEntry(clone, entry.slug);
              assert.ok(
                bySlug,
                `${orderLabel}: no entry for slug ${entry.slug}`,
              );
              assert.equal(real(bySlug.path), real(entry.path), orderLabel);
            }

            // From any worktree, and without a weka.json.
            const inputs = slugIsShadowed(entry, entries)
              ? [entry.name]
              : [entry.name, entry.slug];
            for (const input of inputs) {
              const printed = pathCommand(
                { positionals: [input], flags: [], rest: [] },
                { cwd: entry.path, version: "0.0.0", color: false },
              );
              assert.equal(printed.stderr, "", orderLabel);
              assert.match(printed.stdout, /^[^\n]+\n$/);
              assert.equal(
                real(printed.stdout.slice(0, -1)),
                real(entry.path),
                orderLabel,
              );
            }
          }
        });
      }
    }, CASES);
  });
});
