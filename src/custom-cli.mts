import {
  asksForHelp,
  commandList,
  alignRows,
  optionsHelp,
  parseArguments,
  usageOf,
  type Syntax,
} from "./command-line.mts";
import {
  COMPLETE_COMMAND,
  HELP_OPTIONS,
  VERSION_OPTIONS,
  completeOutput,
  type Completable,
} from "./completion.mts";
import {
  SHELLS,
  customCompletionScript,
  isShell,
} from "./completion-scripts.mts";
import { ExecError, WekaError } from "./weka-error.mts";

/** An argument of a command. */
export interface CliArgument {
  /** The name that help shows, such as `file`. */
  name: string;
  summary?: string;
  /** Whether it can be left out. By default, the command fails without it. */
  optional?: boolean;
  /** Whether it takes all the arguments that are left. Only for the last one. */
  many?: boolean;
  /** The only values it can have. Tab completes them. */
  choices?: readonly string[];
}

/** An option that takes a value, given as `--env x` or `--env=x`. */
export interface CliOption {
  /** What help calls the value, such as `<name>`. */
  value: string;
  summary: string;
  /** The only values it can have. Tab completes them. */
  choices?: readonly string[];
}

/** What a command was given. */
export interface CliInput {
  /** The arguments, in order. */
  args: string[];
  /** The options without a value that were given, such as `--watch`. */
  flags: string[];
  /** The values of the options that take one, by option, such as `--env`. */
  values: Partial<Record<string, string>>;
  /** Everything after `--`, for a command with `passthrough`. */
  rest: string[];
}

export interface CliCommand {
  name: string;
  aliases?: readonly string[];
  /** What it does, in one line without a full stop. */
  summary: string;
  args?: readonly CliArgument[];
  /** Options without a value, such as `--watch`, with what each does. */
  flags?: Readonly<Record<string, string>>;
  /** Options that take a value. */
  valueFlags?: Readonly<Record<string, CliOption>>;
  /** Whether the command takes arguments to pass on, after `--`. */
  passthrough?: boolean;
  /** Runs the command. A number is the exit code, which is otherwise 0. */
  run: (input: CliInput) => number | void | Promise<number | void>;
}

export interface Cli {
  /** The command that starts the CLI, such as `kaka`. */
  name: string;
  /** What `--version` prints. Without it, there is no such option. */
  version?: string;
  commands: readonly CliCommand[];
}

/** The command that every CLI gets. */
const COMPLETION = "completion";

/** Names go into the completion scripts, so they can't have characters that a shell acts on. */
const CLI_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** As CLI_NAME, and with colons, as in npm's `test:e2e`. */
const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const OPTION_NAME = /^--?[A-Za-z0-9][A-Za-z0-9-]*$/;

/** The first problem with the arguments that a command declares. */
function argumentProblem(args: readonly CliArgument[]): string | undefined {
  for (const [index, arg] of args.entries()) {
    if (arg.many === true && index < args.length - 1) {
      return `only the last argument can be 'many', but '${arg.name}' is`;
    }
    if (arg.optional !== true && args[index - 1]?.optional === true) {
      return `'${arg.name}' must be optional, because the argument before it is`;
    }
  }
  return undefined;
}

function commandProblem(command: CliCommand): string | undefined {
  const flags = Object.keys(command.flags ?? {});
  const options = [...flags, ...Object.keys(command.valueFlags ?? {})];
  const bad = options.find(
    (option) => !OPTION_NAME.test(option) || HELP_OPTIONS.includes(option),
  );
  if (bad !== undefined) return `'${bad}' can't be an option`;
  if (new Set(options).size < options.length) {
    return "an option can't be in both 'flags' and 'valueFlags'";
  }
  return argumentProblem(command.args ?? []);
}

/** Throws when `cli` can't work. That is a bug in the CLI, so it isn't a WekaError. */
function check(cli: Cli): void {
  if (!CLI_NAME.test(cli.name) || cli.name === "weka") {
    throw new Error(`'${cli.name}' can't be the name of a CLI`);
  }
  const seen = new Set([COMPLETION]);
  for (const command of cli.commands) {
    for (const name of [command.name, ...(command.aliases ?? [])]) {
      if (!COMMAND_NAME.test(name)) {
        throw new Error(`${cli.name}: '${name}' can't be a command's name`);
      }
      if (seen.has(name)) {
        throw new Error(`${cli.name}: there is already a command '${name}'`);
      }
      seen.add(name);
    }
    const problem = commandProblem(command);
    if (problem !== undefined) {
      throw new Error(`${cli.name} ${command.name}: ${problem}`);
    }
  }
}

function argumentUsage(arg: CliArgument): string {
  const usage = `<${arg.name}>${arg.many === true ? "..." : ""}`;
  return arg.optional === true ? `[${usage}]` : usage;
}

/** The command in the form that weka's own parser, help and completion read. */
function syntaxOf(command: CliCommand): Syntax & Completable {
  const args = command.args ?? [];
  const usage = args.map(argumentUsage);
  if (command.passthrough === true) usage.push("[-- <args>]");
  return {
    name: command.name,
    aliases: command.aliases ?? [],
    args: usage.join(" "),
    summary: command.summary,
    maxPositionals: args.at(-1)?.many === true ? Infinity : args.length,
    flags: command.flags ?? {},
    valueFlags: Object.fromEntries(
      Object.entries(command.valueFlags ?? {}).map(([name, option]) => [
        name,
        // Without choices there is nothing to complete, not even branches.
        { ...option, choices: option.choices ?? [] },
      ]),
    ),
    passthrough: command.passthrough === true ? "optional" : false,
    argumentChoices: args.map((arg) => arg.choices ?? []),
  };
}

function cliHelp(cli: Cli, commands: readonly CliCommand[]): string {
  const options: [string, string][] = [
    ["-h, --help", "Show this help, or help for a command"],
  ];
  if (cli.version !== undefined) {
    options.push(["-v, --version", "Show the version"]);
  }
  return `Usage: ${cli.name} <command> [options]

Commands:
${commandList(commands.map(syntaxOf))}

Options:
${alignRows(options)}

Run '${cli.name} <command> --help' for more about a command.
`;
}

function choicesText(choices: readonly string[] | undefined): string {
  return choices === undefined ? "" : `One of: ${choices.join(", ")}`;
}

function describe(
  summary: string | undefined,
  choices: readonly string[] | undefined,
): string {
  return [summary, choicesText(choices)].filter(Boolean).join(". ");
}

function commandHelp(cli: Cli, command: CliCommand): string {
  const syntax = syntaxOf(command);
  const sections = [
    `Usage: ${cli.name} ${usageOf(syntax)}`,
    `${command.summary}.`,
  ];
  if (syntax.aliases.length > 0) {
    sections.push(`Aliases: ${syntax.aliases.join(", ")}`);
  }
  const args = (command.args ?? []).map(
    (arg) => [`<${arg.name}>`, describe(arg.summary, arg.choices)] as const,
  );
  if (args.length > 0) sections.push(`Arguments:\n${alignRows(args)}`);
  const valueFlags = Object.fromEntries(
    Object.entries(command.valueFlags ?? {}).map(([name, option]) => [
      name,
      { ...option, summary: describe(option.summary, option.choices) },
    ]),
  );
  sections.push(optionsHelp({ ...syntax, valueFlags }));
  return `${sections.join("\n\n")}\n`;
}

/** What is wrong with the arguments, beyond what the parser checks. */
function valueProblem(
  command: CliCommand,
  { args, values }: CliInput,
): string | undefined {
  const declared = command.args ?? [];
  const missing = declared[args.length];
  if (missing !== undefined && missing.optional !== true) {
    return `missing argument <${missing.name}>`;
  }
  const given = [
    ...args.map((value, index) => {
      const arg = declared[Math.min(index, declared.length - 1)];
      return { name: `<${arg?.name}>`, choices: arg?.choices, value };
    }),
    ...Object.entries(values).map(([name, value]) => {
      return { name, choices: command.valueFlags?.[name]?.choices, value };
    }),
  ];
  const wrong = given.find(
    ({ choices, value }) => choices?.includes(value ?? "") === false,
  );
  return wrong === undefined
    ? undefined
    : `${wrong.name} can't be '${wrong.value}'. ${choicesText(wrong.choices)}`;
}

function readInput(command: CliCommand, words: readonly string[]) {
  const parsed = parseArguments(syntaxOf(command), words);
  if (typeof parsed === "string") return parsed;
  const { positionals, flags, values = {}, rest } = parsed;
  const input: CliInput = { args: positionals, flags, values, rest };
  return valueProblem(command, input) ?? input;
}

/** Runs the command and gives its exit code. Errors that aren't for the user are thrown. */
async function runCommand(
  cli: Cli,
  command: CliCommand,
  words: readonly string[],
): Promise<number> {
  if (asksForHelp(words)) {
    process.stdout.write(commandHelp(cli, command));
    return 0;
  }
  const label = `${cli.name} ${command.name}`;
  const input = readInput(command, words);
  if (typeof input === "string") {
    const usage = `${cli.name} ${usageOf(syntaxOf(command))}`;
    process.stderr.write(`${label}: ${input}\n\nUsage: ${usage}\n`);
    return 1;
  }
  try {
    return (await command.run(input)) ?? 0;
  } catch (error) {
    if (!(error instanceof WekaError)) throw error;
    const exitCode = error instanceof ExecError ? error.exitCode : 1;
    // Whoever pressed Ctrl+C knows.
    const interrupted =
      error instanceof ExecError && error.signal !== undefined;
    if (!interrupted) process.stderr.write(`${label}: ${error.message}\n`);
    return exitCode;
  }
}

/** `<cli> completion <shell>`, for the name of the CLI. */
function withCompletion(cli: Cli): CliCommand[] {
  const completion: CliCommand = {
    name: COMPLETION,
    summary: "Print a script that adds tab completion to your shell",
    args: [{ name: "shell", choices: SHELLS }],
    run({ args: [shell = ""] }) {
      if (isShell(shell)) {
        process.stdout.write(customCompletionScript(shell, cli.name));
      }
    },
  };
  return [...cli.commands, completion];
}

async function dispatch(cli: Cli, words: readonly string[]): Promise<number> {
  const commands = withCompletion(cli);
  const [first, ...rest] = words;
  if (first === undefined || HELP_OPTIONS.includes(first)) {
    process.stdout.write(cliHelp(cli, commands));
    return 0;
  }
  if (cli.version !== undefined && VERSION_OPTIONS.includes(first)) {
    process.stdout.write(`${cli.version}\n`);
    return 0;
  }
  if (first === COMPLETE_COMMAND) {
    const options = cli.version === undefined ? [] : VERSION_OPTIONS;
    process.stdout.write(
      completeOutput(rest, commands.map(syntaxOf), undefined, [
        ...HELP_OPTIONS,
        ...options,
      ]),
    );
    return 0;
  }
  const command = commands.find(
    ({ name, aliases = [] }) => name === first || aliases.includes(first),
  );
  if (command !== undefined) return runCommand(cli, command, rest);
  const kind = first.startsWith("-") && first !== "-" ? "option" : "command";
  process.stderr.write(
    `${cli.name}: unknown ${kind} '${first}'\n\n${cliHelp(cli, commands)}`,
  );
  return 1;
}

/**
 * Runs a custom CLI, and sets the exit code of this process. `words` are the
 * arguments after the CLI's name. It adds `--help` for the CLI and for each
 * command, and `completion <shell>`.
 */
export async function runCli(
  cli: Cli,
  words: readonly string[] = process.argv.slice(2),
): Promise<void> {
  check(cli);
  process.exitCode = await dispatch(cli, words);
}
