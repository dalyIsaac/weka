import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { assignSlugs, resolveName, shortHash, slugify } from "../src/names.mts";

describe("slugify", () => {
  it("replaces a slash with a dash", () => {
    assert.equal(slugify("feature/x"), "feature-x");
  });

  it("falls back to worktree when nothing is left", () => {
    assert.equal(slugify(""), "worktree");
    assert.equal(slugify("///"), "worktree");
  });

  it("prefixes Windows device names and names that don't start with a letter or digit", () => {
    assert.equal(slugify("CON"), "wt-CON");
    assert.equal(slugify("lpt1.txt"), "wt-lpt1.txt");
    assert.equal(slugify("_x"), "wt-_x");
  });
});

describe("assignSlugs", () => {
  it("gives a colliding name a hash suffix, whatever the input order", () => {
    const names = ["feature/x", "feature-x"];
    const mapping = assignSlugs(names);
    assert.equal(mapping.get("feature-x"), "feature-x");
    assert.equal(
      mapping.get("feature/x"),
      `feature-x-${shortHash("feature/x")}`,
    );
    assert.deepEqual(assignSlugs(names.toReversed()), mapping);
  });
});

describe("resolveName", () => {
  const entries = [{ name: "feature/x", slug: "feature-x" }];

  it("finds an entry by its original name or by its slug", () => {
    assert.deepEqual(resolveName("feature/x", entries), entries[0]);
    assert.deepEqual(resolveName("feature-x", entries), entries[0]);
  });

  it("returns undefined when nothing matches", () => {
    assert.equal(resolveName("other", entries), undefined);
  });
});
