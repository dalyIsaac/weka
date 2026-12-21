import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { assignSlugs, resolveName, slugify } from "../src/names.mts";
import { unsafeName } from "./support/generators.mts";

const MAX_LENGTH = 60;
const SLUG_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DEVICE_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

describe("slugify over unsafe names", () => {
  it("always gives a non-empty, short, safe name", () => {
    hegel.test(
      (tc) => {
        const name = tc.draw(unsafeName());
        const slug = slugify(name);
        const label = JSON.stringify(name);
        assert.ok(slug.length > 0, label);
        assert.ok(slug.length <= MAX_LENGTH, `${label} -> ${slug}`);
        assert.match(slug, SLUG_SHAPE, label);
        assert.doesNotMatch(slug, /[.-]$/, label);
        assert.doesNotMatch(slug, DEVICE_NAME, label);
      },
      { testCases: 300 },
    );
  });

  it("is deterministic", () => {
    hegel.test(
      (tc) => {
        const name = tc.draw(unsafeName());
        assert.equal(slugify(name), slugify(name), JSON.stringify(name));
      },
      { testCases: 200 },
    );
  });

  it("is idempotent", () => {
    hegel.test(
      (tc) => {
        const name = tc.draw(unsafeName());
        const once = slugify(name);
        assert.equal(slugify(once), once, JSON.stringify(name));
      },
      { testCases: 300 },
    );
  });
});

/** The entries of a mapping, sorted by name, so two mappings can be compared. */
function sorted(mapping: Map<string, string>): [string, string][] {
  return [...mapping.entries()].toSorted(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
}

describe("assignSlugs over unsafe names", () => {
  it("gives one distinct slug per distinct name, distinct ignoring case", () => {
    hegel.test(
      (tc) => {
        const names = tc.draw(gs.arrays(unsafeName(), { maxSize: 8 }));
        const mapping = assignSlugs(names);
        const distinct = new Set(names);
        const label = JSON.stringify(names);
        assert.equal(mapping.size, distinct.size, label);
        for (const name of distinct) {
          assert.ok(
            mapping.has(name),
            `${label} missing ${JSON.stringify(name)}`,
          );
        }
        const lowered = [...mapping.values()].map((slug) => slug.toLowerCase());
        assert.equal(new Set(lowered).size, lowered.length, label);
      },
      { testCases: 200 },
    );
  });

  it("gives the same mapping for reversed and shuffled input", () => {
    hegel.test(
      (tc) => {
        const names = tc.draw(gs.arrays(unsafeName(), { maxSize: 8 }));
        const shuffled = tc.draw(gs.permutations(names));
        const expected = sorted(assignSlugs(names));
        const label = JSON.stringify(names);
        assert.deepEqual(
          sorted(assignSlugs(names.toReversed())),
          expected,
          label,
        );
        assert.deepEqual(sorted(assignSlugs(shuffled)), expected, label);
      },
      { testCases: 200 },
    );
  });
});

describe("resolveName over assigned slugs", () => {
  it("resolves every entry by its name, and by its slug unless another entry's name is that slug", () => {
    hegel.test(
      (tc) => {
        const names = tc.draw(gs.arrays(unsafeName(), { maxSize: 8 }));
        const entries = [...assignSlugs(names)].map(([name, slug]) => ({
          name,
          slug,
        }));
        for (const entry of entries) {
          const label = `${JSON.stringify(entry.name)} / ${entry.slug}`;
          assert.equal(
            resolveName(entry.name, entries)?.name,
            entry.name,
            label,
          );
          // A name match wins over a slug match, so another entry whose name
          // equals this slug may be returned instead.
          const bySlug = resolveName(entry.slug, entries);
          assert.ok(
            bySlug?.slug === entry.slug || bySlug?.name === entry.slug,
            label,
          );
        }
      },
      { testCases: 200 },
    );
  });
});
