import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { COMMANDS, findCommand } from "../src/commands.mts";
import { run } from "../src/index.mts";
import { withTempDir } from "./support/temp.mts";

const REPO = "https://github.com/dalyIsaac/weka";
const BRANCH = "[<branch or name>]";

interface Expected {
  name: string;
  aliases?: string[];
  args: string;
  issues: number[];
}

/** The command table, as documented. */
const EXPECTED: Expected[] = [
  { name: "init", args: "", issues: [] },
  { name: "new", args: BRANCH, issues: [4] },
  { name: "up", args: BRANCH, issues: [5] },
  { name: "down", args: BRANCH, issues: [5] },
  { name: "shell", args: BRANCH, issues: [5] },
  { name: "exec", args: `${BRANCH} -- <command>`, issues: [5] },
  { name: "rebuild", args: BRANCH, issues: [5] },
  { name: "code", args: BRANCH, issues: [5] },
  { name: "rm", aliases: ["remove"], args: BRANCH, issues: [4] },
  { name: "prune", args: "", issues: [4] },
  { name: "ls", aliases: ["list"], args: "", issues: [4, 5] },
  { name: "setup", args: "", issues: [3] },
];

/** Arguments that make each command reach its placeholder. */
const SAMPLE_ARGS: Record<string, string[]> = {
  exec: ["main", "--", "npm", "test"],
};

function sampleArgs(command: Expected): string[] {
  if (SAMPLE_ARGS[command.name] !== undefined) {
    return SAMPLE_ARGS[command.name] ?? [];
  }
  return command.args === "" ? [] : ["main"];
}

describe("command table", () => {
  it("matches the documented commands", () => {
    assert.deepEqual(
      COMMANDS.map((command) => command.name),
      EXPECTED.map((command) => command.name),
    );
    for (const expected of EXPECTED) {
      const command = findCommand(expected.name);
      assert.ok(command, expected.name);
      assert.deepEqual(command.aliases, expected.aliases ?? []);
      assert.equal(command.args, expected.args, expected.name);
      assert.deepEqual(command.issues, expected.issues, expected.name);
    }
  });
});

describe("help", () => {
  it("lists every command in the root help", () => {
    const result = run(["--help"]);
    assert.equal(result.exitCode, 0);
    for (const expected of EXPECTED) {
      const usage = expected.args === "" ? "" : ` ${expected.args}`;
      assert.ok(
        result.stdout.includes(`${expected.name}${usage}`),
        `root help lists ${expected.name}`,
      );
    }
  });

  for (const expected of EXPECTED) {
    it(`prints help for ${expected.name} with --help and -h`, () => {
      for (const flag of ["--help", "-h"]) {
        const result = run([expected.name, flag]);
        assert.equal(result.exitCode, 0, `${expected.name} ${flag}`);
        assert.match(
          result.stdout,
          new RegExp(`^Usage: weka ${expected.name}`),
        );
        if (expected.args.includes("<branch or name>")) {
          assert.match(result.stdout, /<branch or name>/);
        }
        for (const alias of expected.aliases ?? []) {
          assert.match(result.stdout, new RegExp(`Aliases: ${alias}`));
        }
      }
    });
  }

  it("shows the command after -- for exec", () => {
    const result = run(["exec", "--help"]);
    assert.match(result.stdout, /<command>/);
    assert.match(result.stdout, /-- <command>/);
  });
});

describe("placeholder commands", () => {
  for (const expected of EXPECTED.filter((c) => c.name !== "init")) {
    for (const name of [expected.name, ...(expected.aliases ?? [])]) {
      it(`${name} is not implemented and links its issues`, () => {
        withTempDir((dir) => {
          const result = run([name, ...sampleArgs(expected)], { cwd: dir });
          assert.equal(result.exitCode, 1, name);
          assert.equal(result.stdout, "");
          assert.match(
            result.stderr,
            new RegExp(`^weka ${expected.name} isn't implemented yet`),
          );
          for (const issue of expected.issues) {
            assert.ok(
              result.stderr.includes(`${REPO}/issues/${issue}`),
              `${name} links issue ${issue}`,
            );
          }
        });
      });
    }
  }

  it("exec requires -- <command>", () => {
    withTempDir((dir) => {
      for (const args of [["exec"], ["exec", "main"], ["exec", "--"]]) {
        const result = run(args, { cwd: dir });
        assert.equal(result.exitCode, 1, JSON.stringify(args));
        assert.match(result.stderr, /missing command; pass it after `--`/);
      }
    });
  });

  it("rejects -- for commands that don't take a command", () => {
    const result = run(["ls", "--"]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /unexpected argument '--'/);
  });

  it("rejects extra positional arguments", () => {
    const result = run(["ls", "extra"]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /unexpected argument 'extra'/);
  });
});

describe("unknown commands", () => {
  it("fails with the command list", () => {
    const result = run(["nope"]);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^weka: unknown command 'nope'/);
    assert.match(result.stderr, /Commands:/);
    assert.match(result.stderr, /new \[<branch or name>\]/);
  });
});
