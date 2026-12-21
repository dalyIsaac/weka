import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { tmpdir } from "node:os";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  COMMANDS,
  findCommand,
  rootHelp,
  usageLine,
} from "../src/commands.mts";
import { run } from "../src/index.mts";
import {
  drawUnknownCommandName,
  positionalWord,
} from "./support/generators.mts";
import { withTempDirAsync } from "./support/temp.mts";

const REPO = "https://github.com/dalyIsaac/weka";
const BRANCH = "[<branch or name>]";
const REQUIRED_BRANCH = "<branch or name>";

interface Expected {
  name: string;
  aliases?: string[];
  args: string;
  issues: number[];
}

/** The command table, as documented. */
const EXPECTED: Expected[] = [
  { name: "init", args: "", issues: [] },
  { name: "new", args: REQUIRED_BRANCH, issues: [] },
  { name: "up", args: BRANCH, issues: [5] },
  { name: "down", args: BRANCH, issues: [5] },
  { name: "shell", args: BRANCH, issues: [5] },
  { name: "exec", args: `${BRANCH} -- <command>`, issues: [5] },
  { name: "rebuild", args: BRANCH, issues: [5] },
  { name: "code", args: BRANCH, issues: [5] },
  { name: "rm", aliases: ["remove"], args: REQUIRED_BRANCH, issues: [5] },
  { name: "prune", args: "", issues: [] },
  { name: "ls", aliases: ["list"], args: "", issues: [5] },
  { name: "about", args: "[--laser]", issues: [] },
  { name: "setup", args: "[<url> [<dir>]]", issues: [] },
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
  it("lists every command in the root help", async () => {
    const result = await run(["--help"]);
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
    it(`prints help for ${expected.name} with --help and -h`, async () => {
      await Promise.all(
        ["--help", "-h"].map(async (flag) => {
          const result = await run([expected.name, flag]);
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
        }),
      );
    });
  }

  it("shows the command after -- for exec", async () => {
    const result = await run(["exec", "--help"]);
    assert.match(result.stdout, /<command>/);
    assert.match(result.stdout, /-- <command>/);
  });
});

describe("placeholder commands", () => {
  for (const expected of EXPECTED.filter(
    (c) => findCommand(c.name)?.handler === undefined,
  )) {
    for (const name of [expected.name, ...(expected.aliases ?? [])]) {
      it(`${name} is not implemented and links its issues`, async () => {
        await withTempDirAsync(async (dir) => {
          const result = await run([name, ...sampleArgs(expected)], {
            cwd: dir,
          });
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
});

/** Every name and alias of the commands that take no arguments. */
const NO_ARGUMENT_NAMES = COMMANDS.flatMap((command) =>
  command.args === "" ? [command.name].concat(command.aliases) : [],
);

describe("argument errors", () => {
  it("rejects any extra argument for commands that take none", async () => {
    await hegel.testAsync(
      async (tc) => {
        const name = tc.draw(gs.sampledFrom(NO_ARGUMENT_NAMES));
        const words = tc.draw(
          gs.arrays(positionalWord(), { minSize: 1, maxSize: 3 }),
        );
        const dashAt = tc.draw(gs.integers({ minValue: -1, maxValue: 3 }));
        const args = [...words];
        if (dashAt >= 0) args.splice(Math.min(dashAt, args.length), 0, "--");
        const result = await run([name, ...args], { cwd: tmpdir() });
        const command = findCommand(name);
        assert.ok(command);
        assert.equal(result.exitCode, 1, JSON.stringify(args));
        assert.equal(result.stdout, "");
        // The parser stops at the first `--`, which no such command accepts.
        const offender = args.includes("--") ? "--" : args[0];
        assert.ok(
          result.stderr.startsWith(
            `weka ${command.name}: unexpected argument '${offender}'`,
          ),
          result.stderr,
        );
        assert.ok(result.stderr.includes(`Usage: ${usageLine(command)}`));
      },
      { testCases: 100 },
    );
  });

  it("rejects exec without a command after --", async () => {
    await hegel.testAsync(
      async (tc) => {
        const words = tc.draw(
          gs.arrays(
            gs.oneOf(
              positionalWord(),
              gs.fromRegex("-[a-z]{1,5}", { fullmatch: true }),
            ),
            { maxSize: 3 },
          ),
        );
        tc.assume(!words.includes("-h"));
        const trailingDash = tc.draw(gs.booleans());
        const args = trailingDash ? [...words, "--"] : words;
        const result = await run(["exec", ...args], { cwd: tmpdir() });
        const command = findCommand("exec");
        assert.ok(command);
        assert.equal(result.exitCode, 1, JSON.stringify(args));
        assert.ok(result.stderr.includes(`Usage: ${usageLine(command)}`));
        const onlyOnePositional =
          words.length <= 1 && words.every((word) => !word.startsWith("-"));
        if (onlyOnePositional) {
          assert.match(result.stderr, /missing command; pass it after `--`/);
        }
      },
      { testCases: 100 },
    );
  });
});

describe("unknown commands", () => {
  it("fail with the root help, naming the argument", async () => {
    await hegel.testAsync(
      async (tc) => {
        const dashes = tc.draw(gs.booleans());
        const name = drawUnknownCommandName(tc, dashes);
        const extra = tc.draw(gs.arrays(positionalWord(), { maxSize: 2 }));
        const result = await run([name, ...extra], { cwd: tmpdir() });
        assert.equal(result.exitCode, 1, name);
        assert.equal(result.stdout, "");
        const kind = dashes ? "option" : "command";
        assert.ok(
          result.stderr.startsWith(`weka: unknown ${kind} '${name}'`),
          result.stderr,
        );
        assert.ok(result.stderr.includes(rootHelp()), name);
        assert.match(result.stderr, /Commands:/);
      },
      { testCases: 100 },
    );
  });
});
