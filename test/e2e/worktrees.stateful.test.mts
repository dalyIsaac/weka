import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { before, after, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { TestCase } from "@hegeldev/hegel";

import { LABEL_REPO, LABEL_WORKTREE } from "../../src/devcontainer-config.mts";
import { shortHash } from "../../src/names.mts";
import { canonicalPath } from "../../src/paths.mts";
import { makeFakeDocker } from "../support/fake-docker.mts";
import { isolatedGitEnv } from "../support/git-env.mts";
import {
  createRepoTemplate,
  type RepoTemplate,
} from "../support/repo-template.mts";
import {
  FIXTURE_REPO,
  ensureBuilt,
  makeTempDir,
  removeDir,
  runCli,
  type CliResult,
} from "./helpers.mts";

/** Branch names for the model. The slash and dash forms share a folder slug. */
const NAMES = ["feature/x", "feature-x", "a", "b/c", "a-b"];

/** Commands per Hegel test case. */
const STEPS = 10;

/** What the model knows about a branch in the primary clone's repository. */
interface Branch {
  /** A local branch exists, whether or not it has a worktree. */
  local: boolean;
  /** The local branch has an upstream, so `unpushed` is judged by `ahead`. */
  tracking: boolean;
  /** Tracking branch has commits its upstream lacks. */
  ahead: boolean;
  /** The branch has commits that main lacks. */
  unmerged: boolean;
  /** origin has the branch. */
  remote: boolean;
  /** origin's copy has commits that main lacks. */
  remoteUnmerged: boolean;
}

/** A worktree the model expects, named after its branch. */
interface Wt {
  slug: string;
  dirty: boolean;
  /** Its dev container, which `weka new` creates and starts. */
  container: "running" | "stopped";
}

interface Model {
  /** The primary clone. */
  dir: string;
  /** Where weka puts worktrees: a folder beside the clone. */
  worktrees: string;
  branches: Map<string, Branch>;
  wts: Map<string, Wt>;
  commits: number;
}

const EMPTY: Branch = {
  local: false,
  tracking: false,
  ahead: false,
  unmerged: false,
  remote: false,
  remoteUnmerged: false,
};

/** So weka never reaches the developer's Docker. */
const fake = makeFakeDocker();

const env = (): NodeJS.ProcessEnv => fake.env(isolatedGitEnv());

/** Runs git in `cwd` and throws when it fails. */
function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: env(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Runs the built weka CLI with the isolated environment. */
function weka(cwd: string, args: readonly string[]): CliResult {
  return runCli(cwd, args, env());
}

interface Listed {
  path: string;
  branch: string | undefined;
}

/** `git worktree list`, with the primary clone first. */
function listed(dir: string): Listed[] {
  const items: Listed[] = [];
  for (const line of git(dir, ["worktree", "list", "--porcelain"]).split(
    /\r?\n/,
  )) {
    if (line.startsWith("worktree ")) {
      items.push({ path: line.slice("worktree ".length), branch: undefined });
    } else if (line.startsWith("branch refs/heads/")) {
      const last = items[items.length - 1];
      if (last) last.branch = line.slice("branch refs/heads/".length);
    }
  }
  return items;
}

function localBranches(dir: string): string[] {
  return git(dir, ["branch", "--format=%(refname:short)"])
    .split(/\r?\n/)
    .filter((name) => name !== "");
}

function branchOf(s: Model, name: string): Branch {
  return s.branches.get(name) ?? EMPTY;
}

/** Names whose branch satisfies `keep`, in pool order. */
function named(s: Model, keep: (name: string) => boolean): string[] {
  return NAMES.filter(keep);
}

function pathOf(s: Model, name: string): string {
  const path = listed(s.dir).find((item) => item.branch === name)?.path;
  assert.ok(path, `git lists a worktree for ${name}`);
  return path;
}

/** Whether `rm` or `prune` must refuse without --force. */
function unsafe(b: Branch, wt: Wt): boolean {
  const unpushed = b.tracking ? b.ahead : b.unmerged;
  return wt.dirty || unpushed || b.unmerged;
}

function pick<T>(tc: TestCase, items: readonly T[]): T {
  tc.assume(items.length > 0);
  return tc.draw(gs.sampledFrom(items));
}

/** Every worktree folder git lists is on disk, and the worktrees folder has no orphans. */
function checkLayout(s: Model): void {
  const entries = listed(s.dir).slice(1);
  for (const entry of entries) {
    assert.ok(existsSync(entry.path), `${entry.path} exists`);
  }
  const onDisk = existsSync(s.worktrees) ? readdirSync(s.worktrees) : [];
  assert.deepEqual(
    [...onDisk].toSorted(),
    entries.map((entry) => basename(entry.path)).toSorted(),
  );
}

/** `weka ls` lists the same worktrees, by path and by name, as git does. */
function checkLs(s: Model): void {
  const result = weka(s.dir, ["ls"]);
  assert.equal(result.status, 0, result.stderr);
  const rows = result.stdout.trimEnd().split(/\r?\n/).slice(1);
  const infos = listed(s.dir);
  assert.equal(rows.length, infos.length, result.stdout);
  for (const info of infos) {
    const matches = rows.filter((row) =>
      row
        .replaceAll("\\", "/")
        .split(/\s{2,}/)
        .includes(info.path),
    );
    assert.equal(matches.length, 1, `one row for ${info.path}`);
    if (info.branch !== undefined) {
      assert.ok(matches[0]?.includes(info.branch), info.branch);
    }
    const wt = s.wts.get(info.branch ?? "");
    if (wt !== undefined) {
      assert.match(
        matches[0] ?? "",
        new RegExp(` ${wt.container} +web: \\d+ -> 3000$`),
      );
    }
  }
}

/** Each worktree has its container, in the right state, and none outlives its worktree. */
function checkContainers(s: Model): void {
  const repo = shortHash(canonicalPath(s.dir));
  const actual = fake
    .state()
    .containers.filter((c) => c.labels[LABEL_REPO] === repo)
    .map(
      (c) => `${c.labels[LABEL_WORKTREE]} ${c.running ? "running" : "stopped"}`,
    );
  const expected = [...s.wts.values()].map(
    (wt) => `${wt.slug} ${wt.container}`,
  );
  assert.deepEqual(actual.toSorted(), expected.toSorted());
}

/** The model agrees with git about worktrees and local branches. */
function checkModel(s: Model): void {
  const gitNames = listed(s.dir)
    .slice(1)
    .map((item) => item.branch ?? "")
    .toSorted((a, b) => a.localeCompare(b));
  assert.deepEqual(
    gitNames,
    [...s.wts.keys()].toSorted((a, b) => a.localeCompare(b)),
  );
  const gitBranches = new Set(localBranches(s.dir));
  for (const name of NAMES) {
    assert.equal(
      gitBranches.has(name),
      branchOf(s, name).local,
      `local branch ${name}`,
    );
  }
}

const machine: hegel.stateful.StateMachine<Model> = {
  rules: {
    new: (tc, s) => {
      const name = tc.draw(gs.sampledFrom(NAMES));
      const result = weka(s.dir, ["new", name]);
      if (s.wts.has(name)) {
        assert.equal(result.status, 1, result.stderr);
        return;
      }
      assert.equal(result.status, 0, result.stderr);

      const previous = branchOf(s, name);
      let next: Branch;
      if (previous.local) {
        next = previous;
      } else if (previous.remote) {
        next = {
          ...previous,
          local: true,
          tracking: true,
          ahead: false,
          unmerged: previous.remoteUnmerged,
        };
      } else {
        next = { ...previous, local: true };
      }
      s.branches.set(name, next);
      s.wts.set(name, {
        slug: basename(pathOf(s, name)),
        dirty: false,
        container: "running",
      });
    },

    up: (tc, s) => {
      const name = pick(
        tc,
        named(s, (n) => s.wts.has(n)),
      );
      const result = weka(s.dir, ["up", name]);
      assert.equal(result.status, 0, result.stderr);
      s.wts.get(name)!.container = "running";
    },

    down: (tc, s) => {
      const name = pick(
        tc,
        named(s, (n) => s.wts.has(n)),
      );
      const result = weka(s.dir, ["down", name]);
      assert.equal(result.status, 0, result.stderr);
      s.wts.get(name)!.container = "stopped";
    },

    commit: (tc, s) => {
      const name = pick(
        tc,
        named(s, (n) => s.wts.has(n)),
      );
      const path = pathOf(s, name);
      s.commits++;
      const file = `commit-${s.commits}.txt`;
      writeFileSync(join(path, file), name);
      git(path, ["add", file]);
      git(path, ["commit", "-q", "-m", `Commit ${s.commits}`]);
      s.branches.set(name, {
        ...branchOf(s, name),
        ahead: true,
        unmerged: true,
      });
    },

    push: (tc, s) => {
      const name = pick(
        tc,
        named(s, (n) => branchOf(s, n).local),
      );
      git(s.dir, [
        "push",
        "-q",
        "-u",
        "origin",
        `refs/heads/${name}:refs/heads/${name}`,
      ]);
      const b = branchOf(s, name);
      s.branches.set(name, {
        ...b,
        tracking: true,
        ahead: false,
        remote: true,
        remoteUnmerged: b.unmerged,
      });
    },

    dirty: (tc, s) => {
      const name = pick(
        tc,
        named(s, (n) => s.wts.has(n)),
      );
      writeFileSync(join(pathOf(s, name), "untracked.txt"), "uncommitted");
      const wt = s.wts.get(name);
      assert.ok(wt);
      wt.dirty = true;
    },

    merge: (tc, s) => {
      const name = pick(
        tc,
        named(s, (n) => branchOf(s, n).local),
      );
      git(s.dir, [
        "merge",
        "--no-ff",
        "-q",
        "-m",
        `Merge ${name}`,
        `refs/heads/${name}`,
      ]);
      git(s.dir, ["push", "-q", "origin", "refs/heads/main:refs/heads/main"]);
      const b = branchOf(s, name);
      s.branches.set(name, {
        ...b,
        unmerged: false,
        remoteUnmerged: false,
      });
    },

    rm: (tc, s) => {
      const name = tc.draw(gs.sampledFrom(NAMES));
      const force = tc.draw(gs.booleans());
      // Pass the folder name sometimes, when it isn't also a branch name.
      const slugs = [...s.wts.values()]
        .map((wt) => wt.slug)
        .filter((slug) => !NAMES.includes(slug));
      const input =
        tc.draw(gs.booleans()) && slugs.length > 0 ? pick(tc, slugs) : name;
      const target =
        [...s.wts.keys()].find((n) => n === input) ??
        [...s.wts.entries()].find(([, wt]) => wt.slug === input)?.[0];

      const args = ["rm", input, "--yes", ...(force ? ["--force"] : [])];
      if (target === undefined) {
        const result = weka(s.dir, args);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /no worktree named/);
        return;
      }

      const path = pathOf(s, target);
      const wt = s.wts.get(target);
      assert.ok(wt);
      const result = weka(s.dir, args);
      if (unsafe(branchOf(s, target), wt) && !force) {
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /--force/);
        assert.ok(existsSync(path), "a refused worktree stays on disk");
        return;
      }
      assert.equal(result.status, 0, result.stderr);
      assert.ok(!existsSync(path), `${path} is gone`);
      // rm keeps the branch, so the branch's state stays as it was.
      s.wts.delete(target);
    },

    prune: (tc, s) => {
      const force = tc.draw(gs.booleans());
      const all = tc.draw(gs.booleans());
      const args = [
        "prune",
        "--yes",
        ...(force ? ["--force"] : []),
        ...(all ? ["--all"] : []),
      ];
      const paths = new Map(
        listed(s.dir)
          .slice(1)
          .map((item) => [item.branch ?? "", item.path]),
      );

      const result = weka(s.dir, args);
      assert.equal(result.status, 0, result.stderr);

      const stillListed = new Set(
        listed(s.dir)
          .slice(1)
          .map((item) => item.branch),
      );
      for (const [name, path] of paths) {
        if (stillListed.has(name)) continue;
        const wt = s.wts.get(name);
        assert.ok(wt);
        // Safety: without --force, prune only removes clean, merged, pushed worktrees.
        if (!force) {
          assert.ok(
            !unsafe(branchOf(s, name), wt),
            `prune removed ${name} while it had unsaved work`,
          );
        }
        assert.ok(!existsSync(path), `${path} is gone`);
        assert.ok(
          !localBranches(s.dir).includes(name),
          `prune deleted branch ${name}`,
        );
        s.wts.delete(name);
        const b = branchOf(s, name);
        s.branches.set(name, {
          ...b,
          local: false,
          tracking: false,
          ahead: false,
          unmerged: false,
        });
      }
    },

    ls: (_tc, s) => {
      checkLs(s);
    },
  },

  invariants: {
    layout: { check: (_tc, s) => checkLayout(s), alwaysCheck: true },
    ls: { check: (_tc, s) => checkLs(s), alwaysCheck: true },
    containers: { check: (_tc, s) => checkContainers(s), alwaysCheck: true },
    model: { check: (_tc, s) => checkModel(s), alwaysCheck: true },
  },
};

/** Built once in `before` from a copy of the fixture. It is never modified. */
let template: RepoTemplate;

before(() => {
  ensureBuilt();
  template = createRepoTemplate({ fixture: FIXTURE_REPO });
});

after(() => {
  template.dispose();
  fake.remove();
});

it("keeps unsaved work safe across random sequences of weka commands", () =>
  hegel.test(
    (tc) => {
      // Each case gets its own copy, so a failing sequence starts from clean state.
      const dir = makeTempDir();
      try {
        const { clone } = template.cloneTemplate(dir);
        hegel.stateful.run(
          tc,
          machine,
          {
            dir: clone,
            worktrees: `${clone}.worktrees`,
            branches: new Map(),
            wts: new Map(),
            commits: 0,
          },
          { stepCount: STEPS },
        );
      } finally {
        removeDir(dir);
      }
    },
    {
      testCases: 5,
      // Each step runs real git and weka processes, so a case is slow by design.
      suppressHealthCheck: [hegel.HealthCheck.TooSlow],
    },
  ));
