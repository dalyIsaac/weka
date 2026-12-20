import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { run } from "../src/index.mts";
import { tempDirInsideRepoReason, withTempDir } from "./support/temp.mts";

// Everything else about init is covered by init.property.test.mts and the
// end-to-end tests in test/e2e/cli.test.mts.
describe("weka init", () => {
  it("fails outside a git repository", (t) => {
    const reason = tempDirInsideRepoReason();
    if (reason !== undefined) {
      t.skip(reason);
      return;
    }
    withTempDir((dir) => {
      const result = run(["init"], { cwd: dir });
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /not inside a git repository/);
      assert.equal(existsSync(join(dir, "weka.json")), false);
    });
  });
});
