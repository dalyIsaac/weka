import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  runCli,
  type Cli,
  type CliArgument,
  type CliCommand,
  type CliInput,
  type CliOption,
} from "../src/common.mts";
import {
  SHELLS,
  customCompletionScript,
  isShell,
} from "../src/completion-scripts.mts";
import { drawCommandArgument, positionalWord } from "./support/generators.mts";

/** A name that can be a command, a choice, or an option once it has dashes. */
const word = (): gs.PrintableGenerator<string> =>
  gs.fromRegex("[a-z][a-z0-9]{0,5}", { fullmatch: true });

interface Outcome {
  exitCode: typeof process.exitCode;
  stdout: string;
  stderr: string;
}

/** Runs the CLI in this process, and gives what it printed and its exit code. */
async function outcomeOf(cli: Cli, words: readonly string[]): Promise<Outcome> {
  const outcome: Outcome = { exitCode: undefined, stdout: "", stderr: "" };
  const before = process.exitCode;
  const { stdout, stderr } = process;
  const writers = {
    stdout: stdout.write.bind(stdout),
    stderr: stderr.write.bind(stderr),
  };
  stdout.write = (text) => ((outcome.stdout += String(text)), true);
  stderr.write = (text) => ((outcome.stderr += String(text)), true);
  try {
    await runCli(cli, words);
    outcome.exitCode = process.exitCode;
  } finally {
    stdout.write = writers.stdout;
    stderr.write = writers.stderr;
    process.exitCode = before;
  }
  return outcome;
}

function drawChoices(tc: hegel.TestCase): { choices?: string[] } {
  return tc.draw(gs.booleans())
    ? {
        choices: tc.draw(
          gs.arrays(word(), { minSize: 1, maxSize: 3, unique: true }),
        ),
      }
    : {};
}

function drawArguments(tc: hegel.TestCase): CliArgument[] {
  const count = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
  const required = tc.draw(gs.integers({ minValue: 0, maxValue: count }));
  const many = tc.draw(gs.booleans());
  return Array.from({ length: count }, (_, index) => ({
    name: tc.draw(word()),
    optional: index >= required,
    many: many && index === count - 1,
    ...drawChoices(tc),
  }));
}

/** A CLI with random commands, whose handlers save what they are given in `ran`. */
function drawCli(tc: hegel.TestCase): { cli: Cli; ran: CliInput[] } {
  const ran: CliInput[] = [];
  const names = tc
    .draw(gs.arrays(word(), { minSize: 1, maxSize: 4, unique: true }))
    .filter((name) => name !== "completion");
  tc.assume(names.length > 0);
  const commands = names.map((name): CliCommand => {
    const options = tc
      .draw(gs.arrays(word(), { maxSize: 4, unique: true }))
      .filter((option) => option !== "help")
      .map((option) => `--${option}`);
    const split = tc.draw(
      gs.integers({ minValue: 0, maxValue: options.length }),
    );
    const flags = options.slice(0, split).map((o) => [o, `About ${o}`]);
    const valueFlags = options
      .slice(split)
      .map((o): [string, CliOption] => [
        o,
        { value: "<branch>", summary: `About ${o}`, ...drawChoices(tc) },
      ]);
    return {
      name,
      summary: `About ${name}`,
      args: drawArguments(tc),
      flags: Object.fromEntries(flags),
      valueFlags: Object.fromEntries(valueFlags),
      passthrough: tc.draw(gs.booleans()),
      run: (input) => void ran.push(input),
    };
  });
  const version = tc.draw(gs.booleans()) ? { version: "1.2.3" } : {};
  return { cli: { name: "kaka", commands, ...version }, ran };
}

const drawCommand = (tc: hegel.TestCase, cli: Cli): CliCommand =>
  tc.draw(gs.sampledFrom([...cli.commands]));

const drawValue = (
  tc: hegel.TestCase,
  { choices }: { choices?: readonly string[] },
): string => tc.draw(choices ? gs.sampledFrom([...choices]) : positionalWord());

/** What a command can be given, and the words that say so. */
function drawValidInput(
  tc: hegel.TestCase,
  command: CliCommand,
): { input: CliInput; words: string[] } {
  const declared = command.args ?? [];
  const required = declared.filter((arg) => !arg.optional).length;
  const extra = declared.at(-1)?.many ? 2 : 0;
  const count = tc.draw(
    gs.integers({ minValue: required, maxValue: declared.length + extra }),
  );
  const args = Array.from({ length: count }, (_, index) =>
    drawValue(tc, declared[Math.min(index, declared.length - 1)] ?? {}),
  );
  const flags = Object.keys(command.flags ?? {}).filter(() =>
    tc.draw(gs.booleans()),
  );
  const values: Record<string, string> = {};
  const words = [command.name, ...flags];
  for (const [name, option] of Object.entries(command.valueFlags ?? {})) {
    if (!tc.draw(gs.booleans())) continue;
    const value = drawValue(tc, option);
    values[name] = value;
    words.push(
      ...(tc.draw(gs.booleans()) ? [name, value] : [`${name}=${value}`]),
    );
  }
  words.push(...args);
  const rest: string[] = [];
  if (command.passthrough && tc.draw(gs.booleans())) {
    const size = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
    for (let i = 0; i < size; i++) rest.push(drawCommandArgument(tc));
    words.push("--", ...rest);
  }
  return { input: { args, flags, values, rest }, words };
}

/** Words that mean something to the CLI, mixed with any others. */
function drawWords(tc: hegel.TestCase, cli: Cli): string[] {
  const known = cli.commands.flatMap((command) => [
    command.name,
    ...Object.keys({ ...command.flags, ...command.valueFlags }),
    ...(command.args ?? []).flatMap((arg) => arg.choices ?? []),
  ]);
  known.push(
    "completion",
    "bash",
    "--",
    "-",
    "-h",
    "--help",
    "-v",
    "__complete",
  );
  const count = tc.draw(gs.integers({ minValue: 0, maxValue: 6 }));
  return Array.from({ length: count }, () =>
    tc.draw(gs.booleans())
      ? tc.draw(gs.sampledFrom(known))
      : drawCommandArgument(tc),
  );
}

// oxlint-disable no-await-in-loop -- outcomeOf replaces process.stdout, so only one can run at a time.
const run = (): void => {};

describe("runCli", () => {
  it("gives the command exactly what was typed for it", () =>
    hegel.testAsync(
      async (tc) => {
        const { cli, ran } = drawCli(tc);
        const { input, words } = drawValidInput(tc, drawCommand(tc, cli));
        const outcome = await outcomeOf(cli, words);
        assert.deepEqual(outcome, { exitCode: 0, stdout: "", stderr: "" });
        assert.deepEqual(ran, [input]);
      },
      { testCases: 300 },
    ));

  it("never throws on any words, and only runs a command with what it declares", () =>
    hegel.testAsync(
      async (tc) => {
        const { cli, ran } = drawCli(tc);
        const words = drawWords(tc, cli);
        const { exitCode, stdout, stderr } = await outcomeOf(cli, words);
        assert.ok(exitCode === 0 || exitCode === 1);
        assert.equal(exitCode === 0, stderr === "");
        if (exitCode === 1) {
          assert.match(stderr, /^kaka/);
          assert.match(stderr, /\n\nUsage: kaka /);
          assert.equal(stdout, "");
          assert.equal(ran.length, 0);
        }
        const [input] = ran;
        if (input === undefined) return;
        const command = cli.commands.find(({ name }) => name === words[0]);
        const declared = command?.args ?? [];
        assert.ok(
          input.args.length >= declared.filter((arg) => !arg.optional).length,
        );
        for (const [index, value] of input.args.entries()) {
          const arg = declared[Math.min(index, declared.length - 1)];
          assert.ok(arg);
          assert.ok(index < declared.length || arg.many);
          assert.ok(arg.choices?.includes(value) !== false);
        }
        for (const flag of input.flags) {
          assert.ok(Object.hasOwn(command?.flags ?? {}, flag));
        }
        for (const [name, value] of Object.entries(input.values)) {
          const { choices } = command?.valueFlags?.[name] ?? {};
          assert.ok(choices?.includes(value ?? "") !== false);
        }
      },
      { testCases: 500 },
    ));

  it("describes every command, option and choice in the help", () =>
    hegel.testAsync(async (tc) => {
      const { cli } = drawCli(tc);
      const root = await outcomeOf(cli, []);
      assert.deepEqual(await outcomeOf(cli, ["--help"]), root);
      for (const { name, summary } of cli.commands) {
        assert.ok(root.stdout.includes(`  ${name}`));
        assert.ok(root.stdout.includes(summary));
      }
      const command = drawCommand(tc, cli);
      const { stdout } = await outcomeOf(cli, [command.name, "--help"]);
      const parts = [
        command.summary,
        ...Object.entries({ ...command.flags }).flat(),
        ...Object.entries({ ...command.valueFlags }).flatMap(
          ([name, { summary, choices = [] }]) =>
            [name, summary].concat(choices),
        ),
        ...(command.args ?? []).flatMap((arg) =>
          [`<${arg.name}>`].concat(arg.choices ?? []),
        ),
      ];
      for (const part of parts) assert.ok(stdout.includes(part), part);
    }));

  it("only completes what the command then accepts", () =>
    hegel.testAsync(
      async (tc) => {
        const { cli, ran } = drawCli(tc);
        const command = drawCommand(tc, cli);
        const { words } = drawValidInput(tc, command);
        const last = words.pop() ?? "";
        // What follows `--` belongs to another program.
        tc.assume(!words.includes("--") && last !== "--");
        const typed = last.slice(
          0,
          tc.draw(gs.integers({ minValue: 0, maxValue: last.length })),
        );
        const { stdout } = await outcomeOf(cli, [
          "__complete",
          ...words,
          typed,
        ]);
        const offered = stdout.split("\n").slice(0, -1);
        for (const candidate of offered) {
          assert.ok(candidate.startsWith(typed));
          const { stderr } = await outcomeOf(cli, [...words, candidate]);
          // It can still lack a value or an argument, but it is never wrong itself.
          assert.doesNotMatch(stderr, /unknown|unexpected|can't be/);
        }
        ran.length = 0;
        // Whatever is one of a fixed set is offered.
        const isChoice =
          words.length === 0 ||
          (last.startsWith("--") && !last.includes("=") && typed !== "");
        if (isChoice) assert.ok(offered.includes(last), last);
      },
      { testCases: 300 },
    ));

  it("refuses a CLI that can't work", async () => {
    const command = { name: "a", summary: "A", run };
    const broken: [Partial<Cli>, RegExp][] = [
      [{ name: "weka" }, /name of a CLI/],
      [{ name: "$(x)" }, /name of a CLI/],
      [{ commands: [{ ...command, name: "-a" }] }, /command's name/],
      [{ commands: [{ ...command, name: "completion" }] }, /already/],
      [
        { commands: [command, { ...command, name: "b", aliases: ["a"] }] },
        /already/,
      ],
      [{ commands: [{ ...command, flags: { "--help": "" } }] }, /option/],
      [{ commands: [{ ...command, flags: { watch: "" } }] }, /option/],
      [
        {
          commands: [
            {
              ...command,
              flags: { "--a": "" },
              valueFlags: { "--a": { value: "<a>", summary: "" } },
            },
          ],
        },
        /both/,
      ],
      [
        {
          commands: [
            { ...command, args: [{ name: "a", many: true }, { name: "b" }] },
          ],
        },
        /last argument/,
      ],
      [
        {
          commands: [
            {
              ...command,
              args: [{ name: "a", optional: true }, { name: "b" }],
            },
          ],
        },
        /must be optional/,
      ],
    ];
    await Promise.all(
      broken.map(([part, message]) =>
        assert.rejects(
          runCli({ name: "kaka", commands: [command], ...part }, []),
          message,
        ),
      ),
    );
  });
});

describe("customCompletionScript", () => {
  it("leaves nothing of weka's own command in the script", () =>
    hegel.test((tc) => {
      const name = tc.draw(
        gs.fromRegex("[a-v][a-v0-9._-]{0,8}", { fullmatch: true }),
      );
      const shell = tc.draw(gs.sampledFrom(SHELLS.filter(isShell)));
      const script = customCompletionScript(shell, name);
      assert.ok(script.includes(`${name} completion ${shell}`));
      assert.ok(script.includes(`${name} __complete`));
      assert.doesNotMatch(script.replaceAll("_weka_custom_", ""), /weka|__cd/);
      // Windows PowerShell reads other characters with a legacy code page.
      assert.doesNotMatch(script, /[^\n\x20-\x7e]/);
    }));
});
