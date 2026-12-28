import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

// src/git.mts spawns git with process.env, so the isolated settings go there too.
Object.assign(process.env, isolatedGitEnv());

import { isMergedInto } from "../src/git.mts";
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
  }).trim();
}

/** Writes each of `files`, or removes it when its content is null, and commits. */
function commit(dir: string, files: Map<string, string | null>): void {
  for (const [name, content] of files) {
    if (content === null) rmSync(join(dir, name), { force: true });
    else writeFileSync(join(dir, name), content);
  }
  run(dir, ["add", "-A"]);
  run(dir, ["commit", "-q", "--allow-empty", "-m", "change"]);
}

/** A clone on a new branch `feat`, with `shared.txt` on both it and main. */
function withBranch(body: (clone: string) => void): void {
  withTempDir((base) => {
    const { clone } = template.cloneTemplate(base);
    commit(clone, new Map([["shared.txt", "1\n2\n3\n"]]));
    run(clone, ["switch", "-q", "-c", "feat"]);
    body(clone);
  });
}

function squash(clone: string): void {
  run(clone, ["switch", "-q", "main"]);
  run(clone, ["merge", "--squash", "-q", "feat"]);
  run(clone, ["commit", "-q", "-m", "Squash"]);
}

/** Changes to a few files: new content, or null to delete. */
const changes = gs.arrays(
  gs.tuples(
    gs.sampledFrom(["shared.txt", "a.txt", "b.txt"]),
    gs.sampledFrom([null, "one\n", "two\n"]),
  ),
  { minSize: 1, maxSize: 3 },
);

describe("isMergedInto properties", () => {
  it("counts a squashed branch as merged exactly when it changed files, also after unrelated commits", () =>
    hegel.test(
      (tc) => {
        const commits = tc.draw(gs.arrays(changes, { maxSize: 3, minSize: 1 }));
        const later = tc.draw(gs.booleans());
        withBranch((clone) => {
          for (const files of commits) commit(clone, new Map(files));
          const changed =
            run(clone, ["diff", "--name-only", "main", "feat"]) !== "";

          run(clone, ["switch", "-q", "main"]);
          assert.equal(isMergedInto(clone, "feat", "main"), false);
          run(clone, ["merge", "--squash", "-q", "feat"]);
          run(clone, ["commit", "-q", "--allow-empty", "-m", "Squash"]);
          if (later) commit(clone, new Map([["later.txt", "later\n"]]));

          assert.equal(isMergedInto(clone, "feat", "main"), changed);
        });
      },
      { testCases: 20 },
    ));
});

describe("isMergedInto", () => {
  it("doesn't count a squash merge that was reverted", () => {
    withBranch((clone) => {
      commit(clone, new Map([["a.txt", "a\n"]]));
      squash(clone);
      run(clone, ["revert", "--no-edit", "HEAD"]);
      assert.equal(isMergedInto(clone, "feat", "main"), false);
    });
  });

  it("doesn't count changes that a merge driver would drop", () => {
    withBranch((clone) => {
      writeFileSync(
        join(clone, ".git", "info", "attributes"),
        "shared.txt merge=ours\n",
      );
      run(clone, ["config", "merge.ours.driver", "true"]);
      commit(clone, new Map([["shared.txt", "feat\n"]]));
      run(clone, ["switch", "-q", "main"]);
      commit(clone, new Map([["shared.txt", "main\n"]]));
      assert.equal(isMergedInto(clone, "feat", "main"), false);
    });
  });
});
