import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

// src/git.mts spawns git with process.env, so the isolated settings go there too.
// node --test runs each test file in its own process, so this doesn't leak.
Object.assign(process.env, isolatedGitEnv());

import { branchExists } from "../src/git.mts";
import { shortHash } from "../src/names.mts";
import {
  createWorktree,
  isInside,
  labelOf,
  listEntries,
  pickSlug,
  pruneCandidates,
  removeEntry,
  resolveEntry,
  type CreateResult,
} from "../src/worktrees.mts";
import { isolatedGitEnv } from "./support/git-env.mts";
import {
  createRepoTemplate,
  type RepoTemplate,
} from "./support/repo-template.mts";
import { withTempDir } from "./support/temp.mts";

let template: RepoTemplate;

before(() => {
  template = createRepoTemplate();
});

after(() => {
  template.dispose();
});

function run(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: isolatedGitEnv(),
  }).trim();
}

function real(path: string): string {
  return realpathSync.native(path);
}

function commitFile(dir: string, name: string): void {
  writeFileSync(join(dir, name), `${name}\n`);
  run(dir, ["add", name]);
  run(dir, ["commit", "-q", "-m", `add ${name}`]);
}

/** A fresh copy of the template's bare `origin` with `main` pushed, and its clone. Returns both paths. */
function cloneWithOrigin(base: string): { origin: string; clone: string } {
  return template.cloneTemplate(base);
}

function created(result: CreateResult): Extract<CreateResult, { ok: true }> {
  if (!result.ok) throw new Error(result.error);
  return result;
}

describe("labelOf", () => {
  it("is the folder name only when that was chosen", () => {
    for (const [name, slug, label] of [
      ["topic", "topic", "topic"],
      ["feature/x", "feature-x", "feature/x"],
      ["feature/x", `feature-x-${shortHash("feature/x")}`, "feature/x"],
      ["feature/x", "short", "short"],
    ] as const) {
      const one = { name, slug };
      assert.equal(labelOf(one, [one]), label);
    }
    // `short` means the worktree with that branch.
    const named = { name: "feature/x", slug: "short" };
    const other = { name: "short", slug: `short-${shortHash("short")}` };
    assert.equal(labelOf(named, [named, other]), "feature/x");
    assert.equal(labelOf(other, [named, other]), "short");
  });
});

describe("createWorktree", () => {
  it("creates a new branch from the default branch", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const worktrees = join(base, "worktrees");

      const result = created(createWorktree(clone, worktrees, "topic"));
      assert.equal(result.how, "new");
      assert.equal(result.entry.name, "topic");
      assert.equal(result.entry.branch, "topic");
      assert.equal(result.entry.slug, "topic");
      assert.equal(real(result.entry.path), real(join(worktrees, "topic")));
      assert.equal(branchExists(clone, "topic"), "local");
    }));

  it("checks out an existing local branch", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      run(clone, ["branch", "local-only"]);

      const result = created(
        createWorktree(clone, join(base, "worktrees"), "local-only"),
      );
      assert.equal(result.how, "existing-local");
      assert.equal(result.entry.branch, "local-only");
    }));

  it("tracks an existing remote branch", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      run(clone, ["push", "-q", "origin", "main:refs/heads/remote-only"]);
      run(clone, ["fetch", "-q", "origin"]);

      const result = created(
        createWorktree(clone, join(base, "worktrees"), "remote-only"),
      );
      assert.equal(result.how, "existing-remote");
      assert.equal(branchExists(clone, "remote-only"), "local");
    }));

  it("turns a branch name with a slash into a folder name with a dash", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const result = created(
        createWorktree(clone, join(base, "worktrees"), "feature/x"),
      );
      assert.equal(result.entry.slug, "feature-x");
      assert.equal(result.entry.branch, "feature/x");
      assert.equal(
        real(result.entry.path),
        real(join(base, "worktrees", "feature-x")),
      );
    }));

  it("appends a hash when the folder name collides case-insensitively", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const worktrees = join(base, "worktrees");
      created(createWorktree(clone, worktrees, "feature/x"));

      // `@` isn't allowed in a folder name, so this also becomes `feature-x`.
      const result = created(createWorktree(clone, worktrees, "feature@x"));
      assert.equal(result.entry.slug, `feature-x-${shortHash("feature@x")}`);
    }));

  it("gives a folder that is already in the worktrees folder a hashed name", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const worktrees = join(base, "worktrees");
      // A leftover folder that git doesn't know about.
      mkdirSync(join(worktrees, "feature-x"), { recursive: true });

      const result = created(createWorktree(clone, worktrees, "feature/x"));
      assert.equal(result.entry.slug, `feature-x-${shortHash("feature/x")}`);
      assert.equal(
        real(result.entry.path),
        real(join(worktrees, `feature-x-${shortHash("feature/x")}`)),
      );
    }));

  it("gives a file in the worktrees folder a hashed name too", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const worktrees = join(base, "worktrees");
      mkdirSync(worktrees, { recursive: true });
      writeFileSync(join(worktrees, "topic"), "leftover\n");

      const result = created(createWorktree(clone, worktrees, "topic"));
      assert.equal(result.entry.slug, `topic-${shortHash("topic")}`);
    }));

  it("refuses a name that is already a worktree", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const worktrees = join(base, "worktrees");
      created(createWorktree(clone, worktrees, "feature/x"));

      const byName = createWorktree(clone, worktrees, "feature/x");
      assert.equal(byName.ok, false);
      assert.match(byName.ok ? "" : byName.error, /already exists/);
    }));

  it("creates a branch whose name is another worktree's slug, in either order", () =>
    withTempDir((base) => {
      // Slash first, then the dash name.
      const first = cloneWithOrigin(join(base, "first"));
      const worktreesA = join(base, "worktrees-a");
      const slashFirst = created(
        createWorktree(first.clone, worktreesA, "a/b"),
      );
      const dashSecond = created(
        createWorktree(first.clone, worktreesA, "a-b"),
      );
      assert.equal(slashFirst.entry.slug, "a-b");
      assert.equal(dashSecond.entry.name, "a-b");
      assert.notEqual(real(slashFirst.entry.path), real(dashSecond.entry.path));
      assert.equal(
        dashSecond.entry.slug,
        pickSlug("a-b", [slashFirst.entry.slug]),
      );
      assert.equal(resolveEntry(first.clone, "a/b")?.branch, "a/b");
      assert.equal(resolveEntry(first.clone, "a-b")?.branch, "a-b");

      // Dash first, then the slash name.
      const second = cloneWithOrigin(join(base, "second"));
      const worktreesB = join(base, "worktrees-b");
      const dashFirst = created(
        createWorktree(second.clone, worktreesB, "a-b"),
      );
      const slashSecond = created(
        createWorktree(second.clone, worktreesB, "a/b"),
      );
      assert.equal(dashFirst.entry.slug, "a-b");
      assert.equal(slashSecond.entry.name, "a/b");
      assert.notEqual(real(dashFirst.entry.path), real(slashSecond.entry.path));
      assert.equal(resolveEntry(second.clone, "a/b")?.branch, "a/b");
      assert.equal(resolveEntry(second.clone, "a-b")?.branch, "a-b");
    }));
});

describe("pickSlug", () => {
  it("keeps the slug when nothing collides, ignoring case", () => {
    assert.equal(pickSlug("feature/x", ["other"]), "feature-x");
    assert.equal(
      pickSlug("Feature/X", ["feature-x"]),
      `Feature-X-${shortHash("Feature/X")}`,
    );
  });
});

describe("resolveEntry and listEntries", () => {
  it("lists linked worktrees without the primary clone, and resolves by name or slug", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      created(createWorktree(clone, join(base, "worktrees"), "feature/x"));

      const entries = listEntries(clone);
      assert.equal(entries.length, 1);
      assert.equal(resolveEntry(clone, "feature/x")?.slug, "feature-x");
      assert.equal(resolveEntry(clone, "feature-x")?.name, "feature/x");
      assert.equal(resolveEntry(clone, "missing"), undefined);
    }));
});

describe("removeEntry", () => {
  it("removes a clean worktree and its merged branch", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const { entry } = created(
        createWorktree(clone, join(base, "worktrees"), "clean"),
      );

      const result = removeEntry(clone, entry, {
        force: false,
        deleteBranch: true,
      });
      assert.deepEqual(result, {
        ok: true,
        worktreeRemoved: true,
        branchDeleted: true,
      });
      assert.equal(existsSync(entry.path), false);
      assert.equal(branchExists(clone, "clean"), "none");
    }));

  it("reports the worktree as removed when its branch can't be deleted", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const { entry } = created(
        createWorktree(clone, join(base, "worktrees"), "stuck"),
      );
      // A second worktree on the same branch, which git allows with --force,
      // makes git refuse to delete the branch.
      run(clone, ["worktree", "add", "--force", join(base, "second"), "stuck"]);

      const result = removeEntry(clone, entry, {
        force: false,
        deleteBranch: true,
      });
      assert.equal(result.ok, false);
      assert.equal(result.worktreeRemoved, true);
      assert.equal(result.branchDeleted, false);
      assert.equal(existsSync(entry.path), false);
      assert.match(result.error ?? "", /couldn't delete branch stuck: /);
      assert.equal(branchExists(clone, "stuck"), "local");
    }));

  it("refuses a dirty worktree without force, and removes it with force", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const { entry } = created(
        createWorktree(clone, join(base, "worktrees"), "dirty"),
      );
      writeFileSync(join(entry.path, "scratch.txt"), "unsaved\n");

      const refused = removeEntry(clone, entry, {
        force: false,
        deleteBranch: false,
      });
      assert.equal(refused.ok, false);
      assert.equal(existsSync(entry.path), true);

      const forced = removeEntry(clone, entry, {
        force: true,
        deleteBranch: false,
      });
      assert.equal(forced.ok, true);
      assert.equal(existsSync(entry.path), false);
    }));
});

describe("pruneCandidates", () => {
  it("finds merged worktrees, those not on the remote, and every worktree with all", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const worktrees = join(base, "worktrees");

      // Committed, pushed and merged into main, so it is merged.
      const merged = created(createWorktree(clone, worktrees, "merged-one"));
      commitFile(merged.entry.path, "merged.txt");
      run(merged.entry.path, ["push", "-q", "-u", "origin", "merged-one"]);
      run(clone, ["merge", "--no-ff", "-q", "-m", "Merge", "merged-one"]);
      run(clone, ["push", "-q", "origin", "main"]);

      // Pushed, then deleted on origin, so its upstream isn't on the remote.
      const gone = created(createWorktree(clone, worktrees, "gone-one"));
      commitFile(gone.entry.path, "gone.txt");
      run(gone.entry.path, ["push", "-q", "-u", "origin", "gone-one"]);
      run(clone, ["push", "-q", "origin", "--delete", "gone-one"]);
      run(clone, ["fetch", "-q", "--prune", "origin"]);

      // Never pushed, so its upstream isn't on the remote.
      const open = created(createWorktree(clone, worktrees, "open-one"));
      commitFile(open.entry.path, "open.txt");

      // No commits, so its tip is main's tip. It is not merged, but never pushed.
      created(createWorktree(clone, worktrees, "fresh-one"));

      // Made without weka, with no upstream, so it is only a candidate with all.
      const local = join(worktrees, "local-one");
      run(clone, ["worktree", "add", "-q", "-b", "local-one", local]);

      const names = (all: boolean) =>
        pruneCandidates(clone, { all })
          .map((c) => [c.entry.name, c.reason])
          .toSorted((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));

      assert.deepEqual(names(false), [
        ["fresh-one", "not on remote"],
        ["gone-one", "not on remote"],
        ["merged-one", "merged"],
        ["open-one", "not on remote"],
      ]);
      assert.deepEqual(names(true), [
        ["fresh-one", "not on remote"],
        ["gone-one", "not on remote"],
        ["local-one", "all"],
        ["merged-one", "merged"],
        ["open-one", "not on remote"],
      ]);
    }));

  it("counts a branch at main's tip as a candidate only with atDefault", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const worktrees = join(base, "worktrees");

      // Fast-forwarded into main after a push, so its tip is main's tip.
      const pushed = created(createWorktree(clone, worktrees, "ff-one"));
      commitFile(pushed.entry.path, "ff.txt");
      run(pushed.entry.path, ["push", "-q", "-u", "origin", "ff-one"]);
      run(clone, ["merge", "--ff-only", "-q", "ff-one"]);
      run(clone, ["push", "-q", "origin", "main"]);

      // Made from main without weka, with no upstream, so its tip is main's tip too.
      const local = join(worktrees, "no-commits");
      run(clone, ["worktree", "add", "-q", "-b", "no-commits", local]);

      const named = (atDefault: boolean) =>
        pruneCandidates(clone, { all: false, atDefault }).map((c) => [
          c.entry.name,
          c.reason,
        ]);
      assert.deepEqual(named(false), []);
      assert.deepEqual(named(true), [
        ["ff-one", "at default"],
        ["no-commits", "at default"],
      ]);
    }));

  it("includes detached worktrees only with all", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const path = join(base, "worktrees", "detached");
      mkdirSync(join(base, "worktrees"), { recursive: true });
      run(clone, ["worktree", "add", "-q", "--detach", path]);

      assert.deepEqual(pruneCandidates(clone, { all: false }), []);
      const all = pruneCandidates(clone, { all: true });
      assert.equal(all.length, 1);
      assert.equal(all[0]?.entry.name, "detached");
      assert.equal(all[0]?.reason, "all");
      const atDefault = pruneCandidates(clone, { all: true, atDefault: true });
      assert.equal(atDefault[0]?.reason, "at default");
    }));

  it("measures merged against the base it is given", () =>
    withTempDir((base) => {
      const { clone } = cloneWithOrigin(base);
      const worktrees = join(base, "worktrees");
      const feat = created(createWorktree(clone, worktrees, "feat", "main"));
      commitFile(feat.entry.path, "feat.txt");

      // develop starts at feat's tip and gets one more commit, so feat is
      // strictly behind develop, and not behind main.
      const dev = created(createWorktree(clone, worktrees, "develop", "main"));
      run(dev.entry.path, ["reset", "-q", "--hard", "feat"]);
      commitFile(dev.entry.path, "develop.txt");

      const merged = (target: string) =>
        pruneCandidates(clone, { all: false, base: target }).filter(
          (c) => c.reason === "merged",
        );
      assert.deepEqual(
        merged("main").map((c) => c.entry.name),
        [],
      );
      assert.deepEqual(
        merged("develop").map((c) => [c.entry.name, c.reason]),
        [["feat", "merged"]],
      );
    }));
});

describe("isInside", () => {
  it("is true for the directory itself and its children, and false for siblings", () => {
    const dir = join("some", "worktrees");
    assert.equal(isInside(dir, dir), true);
    assert.equal(isInside(join(dir, "feature-x"), dir), true);
    assert.equal(isInside(`${dir}-other`, dir), false);
    assert.equal(isInside(join(dir, "..", "clone"), dir), false);
  });

  it("ignores case on Windows and macOS only", () => {
    const dir = join("Some", "Worktrees");
    assert.equal(
      isInside(join(dir, "feature-x"), dir.toLowerCase()),
      process.platform === "win32" || process.platform === "darwin",
    );
  });
});
