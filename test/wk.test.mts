/** scripts/wk.mts, run in a stub project whose npm scripts log their name, and fail when asked. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  REPO_ROOT,
  git,
  makeTempDir,
  removeDir,
  writeText,
} from "./e2e/helpers.mts";

const WK = join(REPO_ROOT, "scripts", "wk.mts");
const CHECKS = ["typecheck", "lint", "schema:check", "pins:check", "fallow"];

/** Logs its first argument, and fails when FAIL names it. */
const STUB = `
import { appendFileSync } from "node:fs";
const [name] = process.argv.slice(2);
appendFileSync("log", name + "\\n");
process.exit((process.env.FAIL ?? "").split(",").includes(name) ? 1 : 0);
`;

/** A test that logs its suite, its variables and whether the option for its name let it run. */
const testFile = (suite: string): string => `
import { appendFileSync } from "node:fs";
import { it } from "node:test";
const { WEKA_REAL_CONTAINERS: containers, WEKA_SHELL_TESTS: shells } = process.env;
for (const name of ["one", "two"]) {
  it(name, () => appendFileSync("log", ["${suite}", name, containers, shells].join(" ").trim() + "\\n"));
}
`;

/** What both of a suite's tests log. */
const both = (suite: string, variables = ""): string[] =>
  ["one", "two"].map((name) => `${suite} ${name}${variables}`);

describe("wk", () => {
  let dir: string;

  before(() => {
    dir = makeTempDir("weka-wk-");
    git(dir, ["init", "-q"]);
    const names = [...CHECKS, "schema", "format", "build"];
    const scripts = Object.fromEntries(
      names.map((name) => [name, `node stub.mjs ${name}`]),
    );
    writeText(join(dir, "package.json"), JSON.stringify({ scripts }));
    writeText(join(dir, "stub.mjs"), STUB);
    writeText(join(dir, "test", "a.test.mts"), testFile("unit"));
    for (const suite of ["e2e", "containers", "shells"]) {
      writeText(join(dir, "test", suite, "a.test.mts"), testFile(suite));
    }
  });
  after(() => removeDir(dir));

  /** Runs wk in a subfolder, and returns what the stubs logged. */
  function wk(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
    const log = join(dir, "log");
    writeText(log, "");
    const inherited = { ...process.env };
    // Set by the test runner that runs this file, or by the person who started it.
    for (const key of [
      "NODE_TEST_CONTEXT",
      "WEKA_REAL_CONTAINERS",
      "WEKA_SHELL_TESTS",
    ]) {
      delete inherited[key];
    }
    const result = spawnSync(process.execPath, [WK, ...args], {
      cwd: join(dir, "test"),
      env: { ...inherited, ...env },
      encoding: "utf8",
    });
    assert.ok(existsSync(log));
    const ran = readFileSync(log, "utf8").split("\n").filter(Boolean);
    return { ...result, ran };
  }

  it("check runs every check, and names exactly the ones that failed", () =>
    hegel.test(
      (tc) => {
        const failing = CHECKS.filter(() => tc.draw(gs.booleans()));
        const { status, stderr, ran } = wk(["check"], {
          FAIL: failing.join(","),
        });
        assert.deepEqual(ran, CHECKS);
        assert.equal(status, failing.length === 0 ? 0 : 1);
        assert.equal(
          stderr.includes(`wk check: failed: ${failing.join(", ")}\n`),
          failing.length > 0,
          stderr,
        );
      },
      { testCases: 6, suppressHealthCheck: [hegel.HealthCheck.TooSlow] },
    ));

  it("test runs one suite, with its variable and node's options", () => {
    for (const [suite, variables] of [
      ["unit", ""],
      ["e2e", ""],
      ["containers", " 1"],
      ["shells", "  1"],
    ] as const) {
      const { ran, status, stdout } = wk(["test", suite]);
      assert.equal(status, 0, stdout);
      assert.deepEqual(ran, ["build", ...both(suite, variables)]);
    }
    const all = wk(["test"]).ran.toSorted();
    const expected = ["unit", "e2e", "containers", "shells"].flatMap((s) =>
      both(s),
    );
    assert.deepEqual(all, ["build", ...expected].toSorted());
    const one = wk(["test", "e2e", "--", "--test-name-pattern=two"]);
    assert.deepEqual(one.ran, ["build", "e2e two"]);
  });

  it("test doesn't run the tests when the build fails", () => {
    const { ran, status } = wk(["test", "unit"], { FAIL: "build" });
    assert.equal(status, 1);
    assert.deepEqual(ran, ["build"]);
  });

  it("runs only npm scripts that weka has", () => {
    const { scripts } = JSON.parse(
      readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
    );
    for (const name of [...CHECKS, "schema", "format", "build"]) {
      assert.ok(Object.hasOwn(scripts, name), name);
    }
  });
});
