/** How a command line is read and described, for weka and for CLIs made with weka/common. */

/** What a command accepts. */
export interface Syntax {
  name: string;
  aliases: readonly string[];
  /** Arguments as shown in usage, for example `[<branch or name>]`. */
  args: string;
  summary: string;
  /** Maximum positional arguments before `--`. */
  maxPositionals: number;
  /** Options the command accepts besides `-h` and `--help`, with what each does. */
  flags: Readonly<Record<string, string>>;
  /** Options that take a value, given as `--from x` or `--from=x`. */
  valueFlags?: Readonly<Record<string, { value: string; summary: string }>>;
  /** Whether `-- <command>` is required, or `optional` when arguments may follow `--`. */
  passthrough: boolean | "optional";
}

export interface ParsedArguments {
  positionals: string[];
  /** The command's own options that were given, such as `--laser`. */
  flags: string[];
  /** The values of the command's options that take one, by option, such as `--from`. */
  values?: Record<string, string>;
  /** Everything after `--`, for commands that pass it on. */
  rest: string[];
}

/** Whether the arguments of a command ask for its help. What follows `--` isn't the command's own. */
export function asksForHelp(args: readonly string[]): boolean {
  const end = args.indexOf("--");
  return (end === -1 ? args : args.slice(0, end)).some(
    (arg) => arg === "-h" || arg === "--help",
  );
}

/** The command and its arguments, without the program's name. */
export function usageOf(command: Syntax): string {
  return `${command.name}${command.args === "" ? "" : ` ${command.args}`}`;
}

/** `rows` of a name and what it means, as aligned and indented lines. */
export function alignRows(
  rows: ReadonlyArray<readonly [name: string, text: string]>,
): string {
  const width = Math.max(0, ...rows.map(([name]) => name.length));
  return rows
    .map(([name, text]) => `  ${name.padEnd(width)}  ${text}`.trimEnd())
    .join("\n");
}

/** One line for each command, for the help of the whole program. */
export function commandList(commands: readonly Syntax[]): string {
  return alignRows(
    commands.map((command) => {
      const alias =
        command.aliases.length > 0
          ? ` (alias ${command.aliases.join(", ")})`
          : "";
      return [usageOf(command), command.summary + alias];
    }),
  );
}

/** The options section of a command's help. */
export function optionsHelp(command: Syntax): string {
  const values = Object.entries(command.valueFlags ?? {}).map(
    ([flag, { value, summary }]) => [`${flag} ${value}`, summary] as const,
  );
  return `Options:\n${alignRows([
    ...Object.entries(command.flags),
    ...values,
    ["-h, --help", "Show this help"],
  ])}`;
}

/** The option that `arg` gives a value to, with the value when it has one, as in `--from=x`. */
function valueOption(
  command: Syntax,
  arg: string,
): { name: string; value: string | undefined } | undefined {
  const [name = "", ...parts] = arg.split("=");
  if (!Object.hasOwn(command.valueFlags ?? {}, name)) return undefined;
  return { name, value: parts.length === 0 ? undefined : parts.join("=") };
}

/** Reads the arguments before `--`, or says what is wrong with them. */
function readOwn(
  command: Syntax,
  args: readonly string[],
): Required<Omit<ParsedArguments, "rest">> | string {
  const positionals: string[] = [];
  const flags: string[] = [];
  const values: Record<string, string> = {};
  const left = args.values();
  for (const arg of left) {
    const option = valueOption(command, arg);
    if (Object.hasOwn(command.flags, arg)) {
      flags.push(arg);
    } else if (option !== undefined) {
      const { name } = option;
      const value = option.value ?? nextValue(left);
      if (value === "") {
        return `${name} needs a value: ${name} ${command.valueFlags?.[name]?.value}`;
      }
      values[name] = value;
    } else if (arg.startsWith("-") && arg !== "-") {
      return `unknown option '${arg}'`;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags, values };
}

/** Takes the value of an option from `left`. Empty when another option, or nothing, comes next. */
function nextValue(left: Iterator<string, undefined>): string {
  const value = left.next().value ?? "";
  return value.startsWith("-") ? "" : value;
}

/**
 * Reads a command's arguments, or says what is wrong with them. `hint` is added
 * to the message when the `--` is missing.
 */
export function parseArguments(
  command: Syntax,
  args: readonly string[],
  hint = "",
): ParsedArguments | string {
  const end = args.indexOf("--");
  if (command.passthrough === true && end === -1) {
    return `missing command; pass it after \`--\`${hint}`;
  }
  const own = readOwn(command, end === -1 ? args : args.slice(0, end));
  if (typeof own === "string") return own;
  if (command.passthrough === false && end !== -1) {
    return `unexpected argument '--'`;
  }
  if (own.positionals.length > command.maxPositionals) {
    return `unexpected argument '${own.positionals[command.maxPositionals]}'`;
  }
  const rest = end === -1 ? [] : args.slice(end + 1);
  if (command.passthrough === true && rest.length === 0) {
    return "missing command; pass it after `--`";
  }
  return { ...own, rest };
}
