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

const content = gs.sampledFrom(["one\n", "two\n"]);

/** Changes to a few files: new content, or null to delete. */
const changes = gs.arrays(
  gs.tuples(
    gs.sampledFrom(["shared.txt", "a.txt", "b.txt"]),
    gs.sampledFrom([null, "one\n", "two\n"]),
  ),
  { minSize: 1, maxSize: 3 },
);

describe("isMergedInto properties", () => {
  it("counts a squashed branch of separate commits as merged, also after unrelated commits", () =>
    hegel.test(
      (tc) => {
        const contents = tc.draw(
          gs.arrays(content, { minSize: 1, maxSize: 3 }),
        );
        const later = tc.draw(gs.booleans());
        withBranch((clone) => {
          for (const [i, text] of contents.entries()) {
            commit(clone, new Map([[`${i}.txt`, text]]));
          }
          assert.equal(isMergedInto(clone, "feat", "main"), false);
          squash(clone);
          if (later) commit(clone, new Map([["later.txt", "later\n"]]));

          assert.equal(isMergedInto(clone, "feat", "main"), true);
        });
      },
      { testCases: 15 },
    ));

  it("doesn't count a branch that changed files again after the squash merge", () =>
    hegel.test(
      (tc) => {
        const first = tc.draw(gs.arrays(changes, { minSize: 1, maxSize: 3 }));
        const then = tc.draw(changes);
        withBranch((clone) => {
          for (const files of first) commit(clone, new Map(files));
          run(clone, ["switch", "-q", "main"]);
          run(clone, ["merge", "--squash", "-q", "feat"]);
          run(clone, ["commit", "-q", "--allow-empty", "-m", "Squash"]);
          run(clone, ["switch", "-q", "feat"]);
          const squashed = run(clone, ["rev-parse", "feat^{tree}"]);
          commit(clone, new Map(then));
          tc.assume(run(clone, ["rev-parse", "feat^{tree}"]) !== squashed);

          assert.equal(isMergedInto(clone, "feat", "main"), false);
        });
      },
      { testCases: 25 },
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

  it("doesn't count a later commit that puts a line back", () => {
    withBranch((clone) => {
      commit(clone, new Map([["shared.txt", "one\n2\n3\n"]]));
      commit(clone, new Map([["a.txt", "a\n"]]));
      squash(clone);
      run(clone, ["switch", "-q", "feat"]);
      commit(clone, new Map([["shared.txt", "1\n2\n3\n"]]));
      assert.equal(isMergedInto(clone, "feat", "main"), false);
    });
  });

  it("counts a rebased branch, but not with a later commit that removes a file", () => {
    withBranch((clone) => {
      commit(clone, new Map([["a.txt", "a\n"]]));
      commit(clone, new Map([["b.txt", "b\n"]]));
      run(clone, ["switch", "-q", "main"]);
      commit(clone, new Map([["later.txt", "later\n"]]));
      run(clone, ["cherry-pick", "main..feat"]);
      assert.equal(isMergedInto(clone, "feat", "main"), true);

      run(clone, ["switch", "-q", "feat"]);
      commit(clone, new Map([["a.txt", null]]));
      assert.equal(isMergedInto(clone, "feat", "main"), false);
    });
  });

  it("counts one commit that was squashed after main was merged into the branch", () => {
    withBranch((clone) => {
      commit(clone, new Map([["a.txt", "a\n"]]));
      run(clone, ["switch", "-q", "main"]);
      commit(clone, new Map([["later.txt", "later\n"]]));
      run(clone, ["switch", "-q", "feat"]);
      run(clone, ["merge", "-q", "--no-edit", "main"]);
      squash(clone);
      assert.equal(isMergedInto(clone, "feat", "main"), true);
    });
  });

  it("doesn't count a later commit that only undoes whitespace", () => {
    withBranch((clone) => {
      commit(clone, new Map([["a.txt", "a\n"]]));
      commit(clone, new Map([["shared.txt", "1\n  2\n3\n"]]));
      run(clone, ["switch", "-q", "main"]);
      commit(clone, new Map([["later.txt", "later\n"]]));
      run(clone, ["cherry-pick", "main..feat"]);
      run(clone, ["switch", "-q", "feat"]);
      commit(clone, new Map([["shared.txt", "1\n2\n3\n"]]));
      assert.equal(isMergedInto(clone, "feat", "main"), false);
    });
  });

  it("doesn't count a later submodule change that .gitmodules ignores", () => {
    withBranch((clone) => {
      // A submodule's entry in the index is a commit id, so no clone is needed.
      const point = (commitId: string): void => {
        const entry = `160000,${commitId},sm`;
        run(clone, ["update-index", "--add", "--cacheinfo", entry]);
        run(clone, ["commit", "-q", "-m", "submodule"]);
      };
      run(clone, ["switch", "-q", "main"]);
      writeFileSync(
        join(clone, ".gitmodules"),
        '[submodule "sm"]\n\tpath = sm\n\turl = ./sm\n\tignore = all\n',
      );
      run(clone, ["add", ".gitmodules"]);
      point("1".repeat(40));
      run(clone, ["switch", "-q", "-C", "feat"]);
      writeFileSync(join(clone, "a.txt"), "a\n");
      run(clone, ["add", "a.txt"]);
      run(clone, ["commit", "-q", "-m", "a"]);
      point("2".repeat(40));
      squash(clone);
      run(clone, ["switch", "-q", "feat"]);
      point("1".repeat(40));
      assert.equal(isMergedInto(clone, "feat", "main"), false);
    });
  });

  it("doesn't count changes that the union merge driver would drop", () => {
    withBranch((clone) => {
      writeFileSync(
        join(clone, ".git", "info", "attributes"),
        "shared.txt merge=union\n",
      );
      commit(clone, new Map([["shared.txt", "1\n3\n"]]));
      run(clone, ["switch", "-q", "main"]);
      commit(clone, new Map([["shared.txt", "1\ntwo\n3\n"]]));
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
