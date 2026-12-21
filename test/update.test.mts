import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  checkPrimaryClone,
  decideFastForward,
  DEFAULT_INTERVAL_MINUTES,
  shouldCheck,
  type RepoState,
} from "../src/update.mts";
import { gitInit, withTempDir } from "./support/temp.mts";

const MS_PER_MINUTE = 60_000;

function drawRepoState(tc: hegel.TestCase): RepoState {
  const branch = tc.draw(
    gs.sampledFrom<string | undefined>(["main", "feature", undefined]),
  );
  return {
    branch,
    defaultBranch: "main",
    dirty: tc.draw(gs.booleans()),
    ahead: tc.draw(gs.integers({ minValue: 0, maxValue: 3 })),
    behind: tc.draw(gs.integers({ minValue: 0, maxValue: 3 })),
  };
}

function repoStates(): gs.PrintableGenerator<RepoState> {
  return gs.composite(drawRepoState);
}

describe("decideFastForward", () => {
  it("is up to date whenever nothing is behind", () =>
    hegel.test((tc) => {
      const state = tc.draw(repoStates());
      assert.deepEqual(decideFastForward({ ...state, behind: 0 }), {
        action: "up-to-date",
      });
    }));

  it("warns about divergence whenever there are local commits and remote commits", () =>
    hegel.test((tc) => {
      const state = tc.draw(repoStates());
      tc.assume(state.ahead > 0 && state.behind > 0);
      assert.deepEqual(decideFastForward(state), {
        action: "warn",
        reason: "diverged",
      });
    }));

  it("fast-forwards a clean clone on the default branch that is only behind", () =>
    hegel.test((tc) => {
      const behind = tc.draw(gs.integers({ minValue: 1, maxValue: 3 }));
      assert.deepEqual(
        decideFastForward({
          branch: "main",
          defaultBranch: "main",
          dirty: false,
          ahead: 0,
          behind,
        }),
        { action: "fast-forward" },
      );
    }));

  it("warns about uncommitted changes when only the working tree is dirty", () =>
    hegel.test((tc) => {
      const behind = tc.draw(gs.integers({ minValue: 1, maxValue: 3 }));
      assert.deepEqual(
        decideFastForward({
          branch: "main",
          defaultBranch: "main",
          dirty: true,
          ahead: 0,
          behind,
        }),
        { action: "warn", reason: "dirty" },
      );
    }));

  it("warns about the checkout when only it is off the default branch, detached included", () =>
    hegel.test((tc) => {
      const behind = tc.draw(gs.integers({ minValue: 1, maxValue: 3 }));
      const branch = tc.draw(
        gs.sampledFrom<string | undefined>(["feature", undefined]),
      );
      assert.deepEqual(
        decideFastForward({
          branch,
          defaultBranch: "main",
          dirty: false,
          ahead: 0,
          behind,
        }),
        { action: "warn", reason: "not-on-default-branch" },
      );
    }));

  it("never fast-forwards when the local branch has commits of its own", () =>
    hegel.test((tc) => {
      const state = tc.draw(repoStates());
      tc.assume(state.ahead > 0);
      assert.notEqual(decideFastForward(state).action, "fast-forward");
    }));

  it("ignores uncommitted changes when nothing is behind", () =>
    hegel.test((tc) => {
      const state = { ...tc.draw(repoStates()), behind: 0 };
      assert.deepEqual(
        decideFastForward({ ...state, dirty: true }),
        decideFastForward({ ...state, dirty: false }),
      );
    }));
});

describe("shouldCheck", () => {
  it("checks on the first invocation, spaces checks by the interval, and never checks within it", () =>
    hegel.test((tc) => {
      const times = tc
        .draw(
          gs.arrays(gs.integers({ minValue: 0, maxValue: 10_000_000 }), {
            maxSize: 30,
          }),
        )
        .toSorted((a, b) => a - b);
      const intervalMs = tc.draw(
        gs.integers({ minValue: 1, maxValue: 3_000_000 }),
      );

      let last: number | undefined;
      const checks: number[] = [];
      for (const now of times) {
        const previous = last;
        const check = shouldCheck(previous, now, intervalMs);
        if (previous === undefined) {
          assert.equal(check, true, "first invocation must check");
        } else if (now - previous < intervalMs) {
          assert.equal(check, false, "invocation within the interval");
        }
        if (check) {
          checks.push(now);
          last = now;
        }
      }
      for (let i = 1; i < checks.length; i++) {
        const gap = (checks[i] ?? 0) - (checks[i - 1] ?? 0);
        assert.ok(gap >= intervalMs, `checks ${gap}ms apart`);
      }
    }));

  it("checks again when the clock has gone back", () => {
    assert.equal(shouldCheck(1_000, 500, MS_PER_MINUTE), true);
  });

  it("uses the default interval of one day", () => {
    assert.equal(DEFAULT_INTERVAL_MINUTES, 1440);
    const day = DEFAULT_INTERVAL_MINUTES * MS_PER_MINUTE;
    assert.equal(shouldCheck(0, day - 1, day), false);
    assert.equal(shouldCheck(0, day, day), true);
  });
});

/** Runs git in `cwd` with a fixed identity, so commits work without global config. */
function git(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

function commitFile(cwd: string, name: string, content: string): void {
  writeFileSync(join(cwd, name), content);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-q", "-m", `add ${name}`]);
}

function configureIdentity(cwd: string): void {
  git(cwd, ["config", "user.name", "Test"]);
  git(cwd, ["config", "user.email", "test@example.invalid"]);
  git(cwd, ["config", "commit.gpgsign", "false"]);
}

function reachableFromHead(cwd: string): Set<string> {
  return new Set(git(cwd, ["rev-list", "HEAD"]).split("\n"));
}

function stampPath(root: string): string {
  return join(root, ".weka", "last-update-check");
}

describe("checkPrimaryClone", () => {
  it("returns nothing when there is no origin remote", () =>
    withTempDir((dir) => {
      gitInit(dir);
      assert.deepEqual(
        checkPrimaryClone(dir, { now: Date.now(), intervalMinutes: 0 }),
        [],
      );
    }));

  it("returns nothing, without throwing, when origin is unreachable; records the stamp and leaves HEAD unchanged", () =>
    withTempDir((dir) => {
      const origin = join(dir, "origin.git");
      const primary = join(dir, "primary");
      git(dir, ["init", "-q", "--bare", origin]);
      git(dir, ["clone", "-q", origin, primary]);
      configureIdentity(primary);
      commitFile(primary, "a.txt", "a\n");
      git(primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
      git(primary, ["fetch", "-q", "origin"]);
      git(primary, ["remote", "set-url", "origin", join(dir, "missing.git")]);
      const headBefore = git(primary, ["rev-parse", "HEAD"]);

      const now = 1_700_000_000_000;
      assert.deepEqual(
        checkPrimaryClone(primary, { now, intervalMinutes: 0 }),
        [],
      );
      // Only the stamp, the absence of a throw and an unchanged HEAD are asserted here. Fetching is covered by the real-git property test below.
      assert.equal(readFileSync(stampPath(primary), "utf8"), `${now}`);
      assert.equal(git(primary, ["rev-parse", "HEAD"]), headBefore);

      assert.deepEqual(
        checkPrimaryClone(primary, {
          now: now + 1_000,
          intervalMinutes: DEFAULT_INTERVAL_MINUTES,
        }),
        [],
      );
      assert.equal(readFileSync(stampPath(primary), "utf8"), `${now}`);
      assert.equal(git(primary, ["rev-parse", "HEAD"]), headBefore);
    }));
});

/** A real-git fixture: a bare origin, a pusher that adds commits, and a primary clone. */
type Fixture = {
  origin: string;
  pusher: string;
  primary: string;
};

function makeFixture(dir: string): Fixture {
  const origin = join(dir, "origin.git");
  const pusher = join(dir, "pusher");
  const primary = join(dir, "primary");
  git(dir, ["init", "-q", "--bare", origin]);
  git(origin, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(dir, ["init", "-q", pusher]);
  configureIdentity(pusher);
  git(pusher, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  commitFile(pusher, "base.txt", "base\n");
  git(pusher, ["remote", "add", "origin", origin]);
  git(pusher, ["push", "-q", "origin", "main"]);
  git(dir, ["clone", "-q", origin, primary]);
  configureIdentity(primary);
  return { origin, pusher, primary };
}

function drawHistory(tc: hegel.TestCase): {
  localOnly: number;
  remoteOnly: number;
  dirty: boolean;
  onDefault: boolean;
} {
  return {
    localOnly: tc.draw(gs.integers({ minValue: 0, maxValue: 3 })),
    remoteOnly: tc.draw(gs.integers({ minValue: 0, maxValue: 3 })),
    dirty: tc.draw(gs.booleans()),
    onDefault: tc.draw(gs.booleans()),
  };
}

describe("checkPrimaryClone on real git history", () => {
  it("never loses local commits, keeps uncommitted changes, and fast-forwards exactly when decideFastForward says so", () =>
    hegel.test(
      (tc) => {
        const history = tc.draw(gs.composite(drawHistory));
        withTempDir((dir) => {
          const { pusher, primary } = makeFixture(dir);

          if (!history.onDefault)
            git(primary, ["checkout", "-q", "-b", "feature"]);
          for (let i = 0; i < history.localOnly; i++) {
            commitFile(primary, `local-${i}.txt`, `local ${i}\n`);
          }
          for (let i = 0; i < history.remoteOnly; i++) {
            commitFile(pusher, `remote-${i}.txt`, `remote ${i}\n`);
          }
          if (history.remoteOnly > 0) {
            git(pusher, ["push", "-q", "origin", "main"]);
          }
          if (history.dirty)
            writeFileSync(join(primary, "base.txt"), "edited\n");

          const before = reachableFromHead(primary);
          const headBefore = git(primary, ["rev-parse", "HEAD"]);
          const expected = decideFastForward({
            branch: history.onDefault ? "main" : "feature",
            defaultBranch: "main",
            dirty: history.dirty,
            ahead: history.localOnly,
            behind: history.remoteOnly,
          });

          const warnings = checkPrimaryClone(primary, {
            now: Date.now(),
            intervalMinutes: 0,
          });

          const after = reachableFromHead(primary);
          for (const commit of before) {
            assert.ok(after.has(commit), `lost local commit ${commit}`);
          }
          if (history.dirty) {
            assert.equal(
              readFileSync(join(primary, "base.txt"), "utf8"),
              "edited\n",
            );
          }
          const headAfter = git(primary, ["rev-parse", "HEAD"]);
          if (expected.action === "fast-forward") {
            assert.equal(headAfter, git(primary, ["rev-parse", "origin/main"]));
          } else {
            assert.equal(headAfter, headBefore);
          }
          assert.equal(warnings.length === 1, expected.action === "warn");

          // A second check within the interval must not fetch: origin/main stays put.
          const stamp = readFileSync(stampPath(primary), "utf8");
          commitFile(pusher, "later.txt", "later\n");
          git(pusher, ["push", "-q", "origin", "main"]);
          const remoteBefore = git(primary, ["rev-parse", "origin/main"]);
          assert.deepEqual(
            checkPrimaryClone(primary, {
              now: Date.now(),
              intervalMinutes: DEFAULT_INTERVAL_MINUTES,
            }),
            [],
          );
          assert.equal(readFileSync(stampPath(primary), "utf8"), stamp);
          assert.equal(
            git(primary, ["rev-parse", "origin/main"]),
            remoteBefore,
          );
        });
      },
      // Each case runs real git several times, which is slow by design.
      {
        testCases: 15,
        suppressHealthCheck: [hegel.HealthCheck.TooSlow],
      },
    ));
});
