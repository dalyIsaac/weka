import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { UPGRADE_COMMAND } from "../src/config.mts";
import { COMMANDS, findCommand, type Command } from "../src/commands.mts";
import { run } from "../src/index.mts";
import { isOlderThan } from "../src/version.mts";
import {
  bigVersion,
  drawNearbyVersion,
  semverVersion,
} from "./support/generators.mts";
import { withTempDir } from "./support/temp.mts";

const VERSION = "0.1.2";
const HELP_FLAGS = new Set(["-h", "--help"]);

/** Every command name and alias, plus the flags and words that matter to the parser. */
const VOCABULARY: string[] = [
  ...COMMANDS.flatMap((command) => [command.name, ...command.aliases]),
  "-h",
  "--help",
  "-v",
  "--version",
  "--",
  "-",
  "--nope",
  "",
];

function drawArgs(tc: hegel.TestCase): string[] {
  const count = tc.draw(gs.integers({ minValue: 0, maxValue: 4 }));
  return Array.from({ length: count }, () =>
    tc.draw(gs.oneOf(gs.sampledFrom(VOCABULARY), gs.text({ maxSize: 8 }))),
  );
}

/** True when `--help` or `-h` appears before `--`. */
function asksForHelp(args: readonly string[]): boolean {
  const end = args.indexOf("--");
  const before = end === -1 ? args : args.slice(0, end);
  return before.some((arg) => HELP_FLAGS.has(arg));
}

/**
 * Exit 0 happens only for the root help, the version, or a known command
 * (or alias) asking for its own help. init can't succeed here: the temporary
 * directory is not a git repository.
 */
function expectsSuccess(args: readonly string[]): boolean {
  const [first, ...rest] = args;
  if (first === undefined) return true;
  if (HELP_FLAGS.has(first) || first === "-v" || first === "--version") {
    return true;
  }
  return findCommand(first) !== undefined && asksForHelp(rest);
}

describe("run() over arbitrary arguments", () => {
  it("never throws, and exits 0 only for help, version or command help", () => {
    withTempDir((dir) => {
      hegel.test(
        (tc) => {
          const args = tc.draw(gs.composite(drawArgs));
          const result = run(args, { cwd: dir, version: VERSION });
          assert.equal(
            result.exitCode === 0,
            expectsSuccess(args),
            JSON.stringify(args),
          );
          assert.ok(
            result.exitCode === 0 || result.stderr.length > 0,
            JSON.stringify(args),
          );
        },
        { testCases: 150 },
      );
    });
  });
});

describe("command names", () => {
  it("resolves every name and alias to exactly one command", () => {
    const names = COMMANDS.flatMap((command) => [
      command.name,
      ...command.aliases,
    ]);
    assert.equal(new Set(names).size, names.length, "duplicate names");
    hegel.test(
      (tc) => {
        const name = tc.draw(gs.sampledFrom(names));
        const owners = COMMANDS.filter(
          (command) => command.name === name || command.aliases.includes(name),
        );
        assert.equal(owners.length, 1, name);
        assert.equal(findCommand(name), owners[0], name);
      },
      { testCases: 50 },
    );
  });
});

/**
 * An independent reading of semver precedence, written out separately from
 * src/version.mts: numbers compare numerically, a prerelease is below its
 * release, and identifiers compare one by one.
 */
function splitVersion(text: string): { core: number[]; pre: string[] } {
  const [main, ...pre] = text.split("-");
  const prerelease = pre.join("-");
  return {
    core: (main ?? "").split(".").map(Number),
    pre: prerelease === "" ? [] : prerelease.split("."),
  };
}

function referenceIsOlder(version: string, minimum: string): boolean {
  const a = splitVersion(version);
  const b = splitVersion(minimum);
  for (let i = 0; i < 3; i++) {
    const x = a.core[i] ?? 0;
    const y = b.core[i] ?? 0;
    if (x !== y) return x < y;
  }
  if (a.pre.length === 0) return false;
  if (b.pre.length === 0) return true;
  for (let i = 0; ; i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return y !== undefined;
    if (y === undefined) return false;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y);
    if (xNumeric) return true;
    if (yNumeric) return false;
    return x < y;
  }
}

const parts = (version: string): bigint[] =>
  version.split(".").map((part) => BigInt(part));

/** Every name and alias of the given commands. */
function namesOf(commands: readonly Command[]): string[] {
  return commands.flatMap((command) => [command.name].concat(command.aliases));
}

describe("minimum version", () => {
  it("orders versions like the reference, including prereleases", () => {
    assert.equal(isOlderThan("0.9.0", "0.10.0"), true);
    assert.equal(isOlderThan("0.10.0", "0.9.0"), false);
    assert.equal(isOlderThan("1.0.0-rc.1", "1.0.0"), true);
    assert.equal(isOlderThan("1.0.0", "1.0.0-rc.1"), false);
    assert.equal(isOlderThan("1.0.0-alpha.2", "1.0.0-alpha.10"), true);
    assert.equal(isOlderThan("1.0.0-alpha", "1.0.0-alpha.1"), true);
    assert.equal(isOlderThan("1.0.0-1", "1.0.0-alpha"), true);
  });

  it("matches the reference for generated version pairs", () => {
    hegel.test(
      (tc) => {
        const version = tc.draw(semverVersion());
        const minimum = tc.draw(semverVersion());
        assert.equal(
          isOlderThan(version, minimum),
          referenceIsOlder(version, minimum),
          `${version} vs ${minimum}`,
        );
      },
      { testCases: 300 },
    );
  });

  it("matches a BigInt reference for versions beyond 2^53", () => {
    hegel.test(
      (tc) => {
        const version = tc.draw(bigVersion());
        const minimum = tc.draw(gs.booleans())
          ? tc.draw(bigVersion())
          : drawNearbyVersion(tc, version);
        const [a, b] = [parts(version), parts(minimum)];
        let expected = false;
        for (let i = 0; i < 3; i++) {
          if (a[i] !== b[i]) {
            expected = (a[i] ?? 0n) < (b[i] ?? 0n);
            break;
          }
        }
        assert.equal(
          isOlderThan(version, minimum),
          expected,
          `${version} ${minimum}`,
        );
        assert.equal(isOlderThan(version, version), false);
      },
      { testCases: 300 },
    );
  });

  it("refuses every command except init exactly when the running version is older", () => {
    const names = namesOf(COMMANDS.filter((c) => c.name !== "init"));
    hegel.test(
      (tc) => {
        const version = tc.draw(semverVersion());
        const minimum = tc.draw(semverVersion());
        const name = tc.draw(gs.sampledFrom(names));
        const command = findCommand(name);
        const args = command?.passthrough ? ["--", "true"] : [];
        const older = referenceIsOlder(version, minimum);
        withTempDir((dir) => {
          writeFileSync(
            join(dir, "weka.json"),
            JSON.stringify({ minimumVersion: minimum }),
          );
          const result = run([name, ...args], { cwd: dir, version });
          const label = `${name} ${version} vs ${minimum}`;
          assert.equal(result.exitCode, 1, label);
          if (older) {
            assert.match(result.stderr, /is older than/, label);
            assert.ok(result.stderr.includes(UPGRADE_COMMAND), label);
            assert.doesNotMatch(result.stderr, /isn't implemented/, label);
          } else {
            assert.doesNotMatch(result.stderr, /is older than/, label);
            assert.match(result.stderr, /isn't implemented yet/, label);
          }
        });
      },
      { testCases: 100 },
    );
  });

  it("checks the version before validating the rest of the file", () => {
    hegel.test(
      (tc) => {
        const version = tc.draw(semverVersion());
        const minimum = tc.draw(semverVersion());
        // Lowercase names can't collide with the camel-case keys weka knows.
        const extra = tc.draw(gs.fromRegex("[a-z]{1,8}", { fullmatch: true }));
        tc.assume(extra !== "ports");
        const older = referenceIsOlder(version, minimum);
        withTempDir((dir) => {
          writeFileSync(
            join(dir, "weka.json"),
            JSON.stringify({ minimumVersion: minimum, [extra]: 1 }),
          );
          const result = run(["ls"], { cwd: dir, version });
          const label = `${version} vs ${minimum} with ${extra}`;
          assert.equal(result.exitCode, 1, label);
          if (older) {
            assert.match(result.stderr, /is older than/, label);
            assert.doesNotMatch(result.stderr, /invalid|Unrecognized/, label);
          } else {
            assert.match(result.stderr, /invalid/, label);
            assert.match(result.stderr, /Unrecognized key/, label);
          }
        });
      },
      { testCases: 100 },
    );
  });

  it("never blocks help, even when weka.json needs a newer weka", () => {
    const names = namesOf(COMMANDS);
    hegel.test(
      (tc) => {
        const name = tc.draw(gs.sampledFrom(names));
        const flag = tc.draw(gs.sampledFrom(["--help", "-h"]));
        withTempDir((dir) => {
          writeFileSync(
            join(dir, "weka.json"),
            JSON.stringify({ minimumVersion: "99.0.0" }),
          );
          const result = run([name, flag], { cwd: dir, version: VERSION });
          assert.equal(result.exitCode, 0, name);
          assert.match(result.stdout, /^Usage: weka /);
          assert.equal(result.stderr, "");
        });
        withTempDir((dir) => {
          writeFileSync(join(dir, "weka.json"), "{ not json");
          assert.equal(run([name, flag], { cwd: dir }).exitCode, 0);
        });
      },
      { testCases: 40 },
    );
  });
});
