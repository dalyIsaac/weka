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

  it("prints the package version for --version", () => {
    const result = run(["--version"]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, `${getVersion()}\n`);
  });
});

describe("about", () => {
  it("colours the logo only when asked to", () => {
    const plain = run(["about"], { version: "1.2.3", color: false });
    const colour = run(["about"], { version: "1.2.3", color: true });
    assert.ok(plain.stdout.endsWith("weka 1.2.3\n"));
    assert.ok(!plain.stdout.includes("\u001b["));
    assert.ok(colour.stdout.includes("\u001b[38;2;"));
  });

  it("adds the laser only with --laser", () => {
    const without = run(["about"], { color: false });
    const laser = run(["about", "--laser"], { color: false });
    assert.equal(laser.exitCode, 0);
    assert.notEqual(laser.stdout, without.stdout);
    assert.ok(laser.stdout.split("\n")[0] !== undefined);
    assert.equal(run(["about", "--lasers"]).exitCode, 1);
    assert.equal(run(["up", "--laser"]).exitCode, 1);
  });
});
