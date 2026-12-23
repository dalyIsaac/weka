import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveName, slugify } from "../src/names.mts";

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
