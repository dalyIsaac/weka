/** The temporary folder that the dev container CLI gets, with a script in place of the CLI. */
import assert from "node:assert/strict";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";

import { runDevcontainer } from "../src/devcontainer-cli.mts";
import { withTempDir } from "./support/temp.mts";

/** Prints what the CLI, a CommonJS script, and a program that it starts see. */
const SCRIPT = `
const tmpdir = 'require("node:os").tmpdir()';
const { execFileSync } = require("node:child_process");
const child = execFileSync(process.execPath, ["-p", tmpdir], { encoding: "utf8" });
console.log(JSON.stringify({ own: eval(tmpdir), child: child.trim() }));
`;

describe("the dev container CLI's temporary folder", () => {
  const override = process.env["WEKA_DEVCONTAINER_CLI"];
  before(() => {
    delete process.env["WEKA_DEVCONTAINER_CLI"];
  });
  after(() => {
    if (override === undefined) delete process.env["WEKA_DEVCONTAINER_CLI"];
    else process.env["WEKA_DEVCONTAINER_CLI"] = override;
  });

  it("is one for each worktree, which the programs it starts don't see", () =>
    withTempDir((root) => {
      const script = join(root, "cli.cjs");
      writeFileSync(script, SCRIPT);
      process.env["WEKA_DEVCONTAINER_CLI"] = script;
      // In a folder of the test's own, so that nothing is left behind.
      const temp = join(root, "tmp");
      mkdirSync(temp);
      const env = { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp };
      const run = (name: string): string => {
        const cwd = join(root, name);
        mkdirSync(cwd, { recursive: true });
        const result = runDevcontainer([], { cwd, env });
        assert.ok(result.ok, result.stderr);
        const { own, child } = JSON.parse(result.stdout);
        assert.equal(child, temp);
        assert.equal(dirname(own), temp);
        const { mode } = statSync(own);
        if (process.platform !== "win32") assert.equal(mode & 0o777, 0o700);
        return own;
      };
      const first = run("one");
      assert.notEqual(run("two"), first);
      assert.equal(run("one"), first, "the CLI finds its files again");
    }));
});
