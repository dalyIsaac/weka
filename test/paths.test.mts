import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join, sep } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { canonicalPath } from "../src/paths.mts";
import { withTempDir } from "./support/temp.mts";

const CASE_INSENSITIVE =
  process.platform === "win32" || process.platform === "darwin";

describe("canonicalPath", () => {
  it("is idempotent", () => {
    hegel.test((tc) => {
      const path = tc
        .draw(
          gs.arrays(
            gs.sampledFrom(["a", "B", "src", "..", ".", "/", sep, "é"]),
            { maxSize: 8 },
          ),
        )
        .join("");
      const once = canonicalPath(path);
      assert.equal(canonicalPath(once), once);
    });
  });

  it("gives one result however a folder is reached", () => {
    hegel.test(
      (tc) => {
        const name = tc.draw(
          gs.fromRegex("[a-z][a-z0-9 _-]{0,8}[a-z0-9]", { fullmatch: true }),
        );
        withTempDir((dir) => {
          const folder = join(dir, name);
          const link = join(dir, "link.d");
          mkdirSync(folder);
          // A junction needs no special rights on Windows; the type is ignored elsewhere.
          symlinkSync(folder, link, "junction");
          const expected = canonicalPath(folder);
          const spellings = [
            `${folder}${sep}`,
            `${folder}${sep}x${sep}..`,
            `${dir}${sep}x${sep}..${sep}${name}`,
            link,
            join(link, "."),
          ];
          if (CASE_INSENSITIVE) spellings.push(join(dir, name.toUpperCase()));
          for (const spelling of spellings) {
            assert.equal(canonicalPath(spelling), expected, spelling);
          }
        });
      },
      { testCases: 25 },
    );
  });
});
