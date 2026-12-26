import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { findUnpinned } from "../scripts/check-pins.mts";
import { REPO_ROOT } from "./e2e/helpers.mts";
import { semverVersion } from "./support/generators.mts";
import { withTempDir } from "./support/temp.mts";

const FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];

/** Ways to turn an exact version into something that isn't one. */
const LOOSEN: ((version: string) => string)[] = [
  (version) => `^${version}`,
  (version) => `~${version}`,
  (version) => `>=${version}`,
  (version) => `${version} || 99.0.0`,
  (version) => `git+https://example.invalid/repo.git#${version}`,
  (version) => version.split(".").slice(0, 2).join("."),
  () => "*",
  () => "latest",
  () => "",
];

describe("check-pins", () => {
  it("reports exactly the dependencies without an exact version", () =>
    hegel.test((tc) => {
      const pkg: Record<string, Record<string, string>> = {};
      const expected: string[] = [];
      for (const field of FIELDS) {
        const dependencies: Record<string, string> = {};
        const versions = tc.draw(gs.arrays(semverVersion(), { maxSize: 4 }));
        for (const [index, exact] of versions.entries()) {
          const name = `package-${index}`;
          // A package under another name.
          const alias = tc.draw(
            gs.sampledFrom(["", "npm:other@", "npm:@scope/other@"]),
          );
          const loosen = tc.draw(gs.booleans())
            ? tc.draw(gs.sampledFrom(LOOSEN))
            : undefined;
          dependencies[name] = alias + (loosen?.(exact) ?? exact);
          if (loosen) expected.push(`${field}: ${name}@${dependencies[name]}`);
        }
        pkg[field] = dependencies;
      }
      assert.deepEqual(findUnpinned(pkg), expected);
    }));

  it("exits with 1 and names the dependency", () =>
    withTempDir((dir) => {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ dependencies: { loose: "^1.0.0", exact: "1.0.0" } }),
      );
      const result = spawnSync(
        process.execPath,
        [join(REPO_ROOT, "scripts", "check-pins.mts")],
        { cwd: dir, encoding: "utf8" },
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /dependencies: loose@\^1\.0\.0/);
      assert.doesNotMatch(result.stderr, /exact@/);
    }));
});
