import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { recordedName } from "../src/recorded-name.mts";
import { drawCommandArgument } from "./support/generators.mts";
import { isolatedGitEnv } from "./support/git-env.mts";
import { gitInit, withTempDir } from "./support/temp.mts";

Object.assign(process.env, isolatedGitEnv());

it("the first branch recorded for a worktree stays, exactly as it was", () =>
  withTempDir((dir) => {
    const path = join(dir, "worktree");
    mkdirSync(path);
    gitInit(path);
    hegel.test(
      (tc) => {
        rmSync(join(path, ".git", "weka-title"), { force: true });
        const first = drawCommandArgument(tc);
        const second = drawCommandArgument(tc);
        tc.assume(first !== "" && second !== "");
        const onBranch = (name: string) => ({ name, branch: name, path });
        const detached = { name: "worktree", branch: undefined, path };
        // Detached before weka knew its branch, such as in a rebase.
        if (tc.draw(gs.booleans())) {
          assert.equal(recordedName(detached), "worktree");
        }
        assert.equal(recordedName(onBranch(first)), first);
        assert.equal(recordedName(onBranch(second)), first);
        assert.equal(recordedName(detached), first);
      },
      { testCases: 40, suppressHealthCheck: [hegel.HealthCheck.TooSlow] },
    );
  }));

it("the current name does when nothing can be recorded", () =>
  withTempDir((dir) => {
    const path = join(dir, "missing");
    assert.equal(recordedName({ name: "a", branch: "a", path }), "a");
  }));
