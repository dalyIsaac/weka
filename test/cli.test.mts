import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { getVersion, run } from "../src/index.mts";

describe("run", () => {
  it("prints help with no arguments", () => {
    const result = run([]);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /^Usage: weka <command> \[options\]/);
    assert.match(result.stdout, /Commands:/);
  });

  it("prints help for --help", () => {
    assert.match(run(["--help"]).stdout, /^Usage: weka/);
  });

  it("prints the package version for --version", () => {
    const result = run(["--version"]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, `${getVersion()}\n`);
  });

  it("fails on an unknown option, with the root help", () => {
    const result = run(["--nope"]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /^weka: unknown option '--nope'/);
    assert.match(result.stderr, /Usage: weka <command> \[options\]/);
  });

  it("fails on an unknown command, with the root help", () => {
    const result = run(["frobnicate"]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /^weka: unknown command 'frobnicate'/);
    assert.match(result.stderr, /Commands:/);
  });
});
