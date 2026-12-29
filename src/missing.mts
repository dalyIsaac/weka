import { configSchema } from "./config.mts";
import { cancelOnCtrlD } from "./confirm.mts";
import { containerStates, type ContainerState } from "./container-state.mts";
import { canonicalPath } from "./paths.mts";
import { containing, locate } from "./repo.mts";
import { isInside, listEntries, type Entry } from "./worktrees.mts";

import type { Command, Context, Parsed, RunResult } from "./commands.mts";

/** A worktree that a prompt offers. */
export interface Choice {
  entry: Entry;
  container: ContainerState;
}

/** Asks for the arguments that were left out. Each gives undefined when the user cancels. */
export interface Prompter {
  worktree(
    message: string,
    choices: readonly Choice[],
  ): Promise<Entry | undefined>;
  name(message: string): Promise<string | undefined>;
}

/** What a command's `<branch or name>` stands for when it is left out. */
export type Need = "new-name" | "worktree" | "other-worktree";

export interface Situation {
  command: string;
  need: Need;
  /** Whether the argument was given. */
  given: boolean;
  /** Whether stdin and stdout are both terminals. */
  terminal: boolean;
  /** Whether the user asked for no questions. */
  quiet: boolean;
  /** Whether the current folder is in a worktree. */
  inWorktree: boolean;
  /** The primary clone, when the current folder is in it. */
  primary: string | undefined;
  /** How many worktrees could be chosen. */
  choices: number;
}

export type MissingDecision =
  | { action: "run" }
  | { action: "ask" }
  | { action: "fail"; message: string };

const NEW_HINT = "Create one with 'weka new <branch>'.";

/** Whether to run the command as it is, ask for its `<branch or name>`, or fail. */
export function decideMissing(situation: Situation): MissingDecision {
  const { command, need, choices, primary } = situation;
  if (situation.given) return { action: "run" };
  if (need === "worktree" && situation.inWorktree) return { action: "run" };
  if (!situation.terminal || situation.quiet) {
    if (need !== "worktree") {
      return {
        action: "fail",
        message: `weka ${command} needs a branch or name`,
      };
    }
    const where =
      primary === undefined
        ? "you're not in a worktree."
        : `${primary} is the primary clone, and weka runs dev containers only in worktrees. ${NEW_HINT}`;
    return {
      action: "fail",
      message: `weka ${command}: pass a branch or name, because ${where}`,
    };
  }
  if (need !== "new-name" && choices === 0) {
    const none =
      need === "other-worktree" && situation.inWorktree
        ? "the worktree you're in is the only one. cd out of it first."
        : `there are no worktrees. ${NEW_HINT}`;
    return { action: "fail", message: `weka ${command}: ${none}` };
  }
  return { action: "ask" };
}

/** Whether a worktree's branch or folder name contains what was typed, ignoring case. */
export function matchesSearch(
  search: string,
  entry: Pick<Entry, "name" | "slug">,
): boolean {
  const text = search.trim().toLowerCase();
  return [entry.name, entry.slug].some((name) =>
    name.toLowerCase().includes(text),
  );
}

/** What is wrong with the name of a new worktree, or undefined. */
export function nameProblem(name: string): string | undefined {
  if (name.trim() === "") return "Type a branch or worktree name.";
  return configSchema.shape.defaultBranch.safeParse(name.trim()).success
    ? undefined
    : "That isn't a valid git branch name.";
}

/** A folder name can hold control characters, which would reach the terminal. */
function printable(text: string): string {
  return text.replace(/\p{Cc}/gu, "?");
}

/** One line per choice: its label, then its container's status. */
export function choiceLabels(choices: readonly Choice[]): string[] {
  const names = choices.map(({ entry }) =>
    printable(
      entry.branch === undefined ? `${entry.label} (detached)` : entry.label,
    ),
  );
  const width = Math.max(0, ...names.map((name) => name.length));
  return choices.map(({ container }, index) => {
    const status = container === "none" ? "no container" : container;
    return `${(names[index] ?? "").padEnd(width)}  ${status}`;
  });
}

/** Asks in the terminal. clack is only loaded when there is something to ask. */
const terminalPrompter: Prompter = {
  async worktree(message, choices) {
    const { autocomplete, isCancel } = await import("@clack/prompts");
    const labels = choiceLabels(choices);
    const picked = await cancelOnCtrlD((signal) =>
      autocomplete<Entry>({
        signal,
        message,
        options: choices.map(({ entry }, index) => ({
          value: entry,
          label: labels[index] ?? entry.label,
        })),
        maxItems: 10,
        filter: (search, option) => matchesSearch(search, option.value),
        validate: (value) =>
          value === undefined ? "Choose a worktree." : undefined,
      }),
    );
    return isCancel(picked) ? undefined : picked;
  },
  async name(message) {
    const { isCancel, text } = await import("@clack/prompts");
    const typed = await cancelOnCtrlD((signal) =>
      text({
        message,
        validate: (value) => nameProblem(value ?? ""),
        signal,
      }),
    );
    return isCancel(typed) ? undefined : typed.trim();
  },
};

function needOf(command: Command): Need | undefined {
  if (!command.args.includes("<branch or name>")) return undefined;
  // weka cd and weka path go to the primary clone.
  if (command.defaultsTo !== undefined) return undefined;
  if (command.candidates === "branches") return "new-name";
  return command.candidates === "other-worktrees"
    ? "other-worktree"
    : "worktree";
}

function failure(message: string): RunResult {
  return { exitCode: 1, stdout: "", stderr: `${message}\n` };
}

async function ask(
  command: Command,
  parsed: Parsed,
  context: Context,
): Promise<Parsed | RunResult> {
  const need = needOf(command);
  if (need === undefined || parsed.positionals.length > 0) return parsed;

  const repo = locate(context);
  if (typeof repo === "string") {
    return failure(repo.replace(/^weka: /, `weka ${command.name}: `));
  }
  const entries = listEntries(repo.primary);
  // As weka rm does, which refuses every worktree that holds the current folder.
  const offered =
    need === "other-worktree"
      ? entries.filter((entry) => !isInside(repo.cwd, entry.path))
      : entries;
  const decision = decideMissing({
    command: command.name,
    need,
    given: false,
    terminal: context.terminal === true,
    // weka rm --yes promises to ask nothing, and would remove a worktree on one stray Enter.
    quiet: need === "other-worktree" && parsed.flags.includes("--yes"),
    inWorktree: containing(repo.cwd, entries) !== undefined,
    primary: isInside(repo.cwd, canonicalPath(repo.primary))
      ? repo.primary
      : undefined,
    choices: offered.length,
  });
  if (decision.action === "run") return parsed;
  if (decision.action === "fail") return failure(decision.message);

  const prompter = context.prompter ?? terminalPrompter;
  if (need === "new-name") {
    const name = await prompter.name("Branch or name for the new worktree");
    return name === undefined
      ? failure("Aborted")
      : { ...parsed, positionals: [name] };
  }
  const states = containerStates(repo.primary, entries);
  const worktree = await prompter.worktree(
    `Worktree for weka ${command.name}`,
    offered.map((entry) => ({ entry, container: states.of(entry) })),
  );
  return worktree === undefined
    ? failure("Aborted")
    : { ...parsed, positionals: [worktree.name], worktree };
}

/**
 * Asks for the command's `<branch or name>` when it was left out and is needed.
 * Gives the arguments to run the command with, or the result when it can't run.
 */
export async function askForMissing(
  command: Command,
  parsed: Parsed,
  context: Context,
): Promise<Parsed | RunResult> {
  try {
    return await ask(command, parsed, context);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return failure(`weka ${command.name}: ${reason}`);
  }
}
