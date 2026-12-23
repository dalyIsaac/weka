import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";

import { setMinimumVersion } from "../scripts/minimum-version.mts";
import { REPO_ROOT } from "./e2e/helpers.mts";
import { semverVersion } from "./support/generators.mts";

describe("release", () => {
  it("changes only the minimum version in weka.json", () => {
    const original = readFileSync(join(REPO_ROOT, "weka.json"), "utf8");
    const [before, after, ...rest] = original.split(
      /(?<="minimumVersion": ")[^"]*(?=")/,
    );
    assert.deepEqual(rest, []);
    hegel.test((tc) => {
      const version = tc.draw(semverVersion());
      assert.equal(
        setMinimumVersion(original, version),
        `${before}${version}${after}`,
      );
    });
  });
});
