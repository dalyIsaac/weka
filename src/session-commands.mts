import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { worktreeColour } from "./colour.mts";
import {
  DEVCONTAINER_DIR,
  DEVCONTAINER_FILE,
  failure,
  findTarget,
  loadTarget,
  ownContainer,
  requireTools,
  sessionFor,
  up,
  upWorktree,
  type Session,
  type Target,
} from "./container-commands.mts";
import { projectEnv, type Container } from "./container.mts";
import { runDevcontainer } from "./devcontainer-cli.mts";
import { composeProjectName } from "./devcontainer-config.mts";
import { canonicalPath } from "./paths.mts";
import { editorHostPath } from "./editor-path.mts";
import { declaredVariables, terminalEnv } from "./env.mts";
import { exec } from "./exec.mts";
import {
  TOKEN_HINT,
  hasSavedLogin,
  isSignedIn,
  skipClaudeLogin,
} from "./harness-files.mts";
import {
  claudeIsSignedIn,
  resolveHarnesses,
  type Harness,
} from "./harnesses.mts";
import { addKnownHosts } from "./known-hosts.mts";
import { defaultRunner } from "./prerequisites.mts";
import { recordedName } from "./recorded-name.mts";
import { keepNetworkLimited } from "./network.mts";
import { startSigner } from "./signer.mts";
import { SHOW_TITLE, titleArguments } from "./title-bar.mts";

import type { Config } from "./config.mts";
import type { Context, Parsed, RunResult } from "./commands.mts";

/**
 * The container user's login shell from /etc/passwd, or else bash, or else sh.
 * It needs only a POSIX sh. An account without a shell has nologin or false.
 */
const LOGIN_SHELL = [
  "weka_uid=$(id -u)",
  "weka_shell=",
  'while IFS=: read -r _ _ weka_id _ _ _ weka_entry; do if [ "$weka_id" = "$weka_uid" ]; then weka_shell=$weka_entry; break; fi; done < /etc/passwd',
  "case ${weka_shell##*/} in nologin|false) weka_shell= ;; esac",
  'if [ ! -x "$weka_shell" ]; then weka_shell=$(command -v bash || command -v sh); fi',
  'exec "$weka_shell" -l',
].join("; ");

/** Finds the worktree and checks that its folder is there and that the tools work. */
function openTarget(context: Context, parsed: Parsed): Target {
  const target = findTarget(context, parsed);
  if (!existsSync(target.entry.path)) {
    throw new Error(`the folder ${target.entry.path} is missing`);
  }
  requireTools(["docker"]);
  return target;
}

/** Options that pass on the terminal's colours, unless the config sets those variables itself. */
function terminalOptions(worktree: string): string[] {
  if (!process.stdout.isTTY) return [];
  const config = generatedConfig(worktree);
  const own = new Set(
    ["containerEnv", "remoteEnv"].flatMap((key) =>
      Object.keys(Object(Reflect.get(config, key))),
    ),
  );
  return Object.entries(terminalEnv(process.platform, process.env))
    .filter(([name]) => !own.has(name))
    .map(([name, value]) => `--remote-env=${name}=${value}`);
}

/** Runs `args` in a running container, with weka's own stdin, stdout and stderr. */
function runIn(
  { entry, key }: Target,
  container: Container,
  session: Session,
  args: readonly string[],
): RunResult {
  keepNetworkLimited(container.id, entry.path, session.limits, warnNow);
  const result = runDevcontainer(
    [
      "exec",
      "--container-id",
      container.id,
      "--workspace-folder",
      ".",
      // Before the session's own variables, which win.
      ...terminalOptions(entry.path),
      // Also in devcontainer.json, except for one that wasn't set when weka up wrote it.
      ...session.options,
      // Without it, the CLI reads a command that starts with a dash as an option.
      "--",
      ...args,
    ],
    {
      cwd: entry.path,
      env: {
        ...projectEnv(composeProjectName(key.repo, key.worktree)),
        ...session.env,
        ...session.execEnv,
      },
      output: "inherit",
    },
  );
  if (result.status === undefined) {
    throw new Error(
      `devcontainer exec failed: ${result.stderr || "it was stopped"}`,
    );
  }
  return { exitCode: result.status, stdout: "", stderr: "" };
}

/** Runs what `args` returns in the target's container, with weka's own stdin, stdout and stderr. */
function runInside(
  command: string,
  parsed: Parsed,
  context: Context,
  args: (target: Target) => readonly string[],
): RunResult {
  try {
    const target = openTarget(context, parsed);
    const { entry, key } = target;
    const container = ownContainer(target);
    if (container?.running !== true) {
      // A worktree can win the primary clone's name, so no name is suggested there.
      const fix =
        canonicalPath(entry.path) === key.repo
          ? "'weka up' in the primary clone"
          : `'weka up ${entry.label}'`;
      throw new Error(
        container === undefined
          ? `${entry.label} has no dev container. Create it with ${fix}.`
          : `the dev container for ${entry.label} isn't running. Start it with ${fix}.`,
      );
    }
    const { config } = loadTarget(entry, context);
    const session = sessionFor(config, entry.path);
    startSigner(container.id, entry.path, "keep", session.githubLogin);
    return runIn(target, container, session, args(target));
  } catch (error) {
    return failure(command, error);
  }
}

export function execWorktree(parsed: Parsed, context: Context): RunResult {
  return runInside("exec", parsed, context, () => parsed.rest);
}

export function shellWorktree(parsed: Parsed, context: Context): RunResult {
  return runInside("shell", parsed, context, ({ entry }) => {
    const title = recordedName(entry);
    const colour = context.color ? worktreeColour(title) : undefined;
    return [
      "sh",
      "-c",
      `${SHOW_TITLE}\n${LOGIN_SHELL}`,
      "sh",
      ...titleArguments(title, colour),
    ];
  });
}

/**
 * The URI that opens `folder` in the dev container of a worktree. The Dev
 * Containers extension takes the worktree's path on the host, in hex.
 */
export function devContainerUri(hostPath: string, folder: string): string {
  const authority = Buffer.from(hostPath, "utf8").toString("hex");
  const path = folder.split("/").map(encodeURIComponent).join("/");
  return `vscode-remote://dev-container+${authority}${path.startsWith("/") ? "" : "/"}${path}`;
}

/** The worktree's generated devcontainer.json. */
function generatedConfig(worktree: string): object {
  const path = join(worktree, DEVCONTAINER_DIR, DEVCONTAINER_FILE);
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `can't read ${path}: ${reason}\nRun 'weka up' to generate it again.`,
      { cause: error },
    );
  }
  return typeof config === "object" && config !== null ? config : {};
}

/** Where the generated devcontainer.json puts the worktree in the container. */
function workspaceFolder(worktree: string): string {
  const path = join(worktree, DEVCONTAINER_DIR, DEVCONTAINER_FILE);
  const folder: unknown = Reflect.get(
    generatedConfig(worktree),
    "workspaceFolder",
  );
  if (typeof folder !== "string") {
    throw new Error(
      `${path} has no workspaceFolder. Run 'weka up' to generate it again.`,
    );
  }
  return folder;
}

/**
 * Warns and returns when the check of a running container fails and nothing has
 * replaced it, so it can still be opened. Otherwise, and when `--rebuild` asked
 * for a new one, throws `error`.
 */
function openUnchecked(
  target: Target,
  before: Container | undefined,
  parsed: Parsed,
  error: unknown,
  warn: (text: string) => void,
): { container: Container; started: undefined } {
  if (!before?.running || parsed.flags.includes("--rebuild")) throw error;
  const now = ownContainer(target);
  if (now?.id !== before.id || !now.running) throw error;
  const reason = error instanceof Error ? error.message : String(error);
  warn(
    `couldn't check whether the dev container for ${target.entry.label} is up to date, so it is opened as it is: ${reason}`,
  );
  return { container: now, started: undefined };
}

/**
 * Starts the target's container if it isn't running. With `checkStale`, also
 * recreates one that is out of date, asking first when a person can answer, and
 * takes `--rebuild` and `--yes` as `weka up` does.
 * Returns the container, and what `weka up` printed if it did anything.
 */
async function ensureRunning(
  target: Target,
  parsed: Parsed,
  context: Context,
  warn: (text: string) => void,
  { checkStale = false } = {},
): Promise<{ container: Container; started: string | undefined }> {
  const { label } = target.entry;
  const before = ownContainer(target);
  if (before?.running && !checkStale) {
    return { container: before, started: undefined };
  }
  if (!before?.running) {
    // Written now, because starting it can take minutes and shows its own output.
    process.stderr.write(
      `The dev container for ${label} isn't running, so weka is starting it.\n`,
    );
  }
  // Without a person, stdin belongs to the shell, so nothing may read it.
  const asks = context.interactive === true || context.confirm !== undefined;
  let output: string;
  try {
    output = await up(
      { ...parsed, flags: checkStale ? parsed.flags : [] },
      checkStale && !asks ? { ...context, confirm: () => false } : context,
      warn,
      { onlyIfNeeded: checkStale },
    );
  } catch (error) {
    // Only a check can get here with a running container.
    return openUnchecked(target, before, parsed, error, warn);
  }
  const started = output === "" ? undefined : output;
  const container = ownContainer(target);
  if (container?.running !== true) {
    throw new Error(`the dev container for ${label} isn't running`);
  }
  return { container, started };
}

/** Runs the command after the message, or prints the message when it isn't there. */
const RUN_OR_EXPLAIN =
  'command -v "$1" >/dev/null 2>&1 || { printf "%s\\n" "$0" >&2; exit 127; }; exec "$@"';

/** Warns straight away, because a harness can take over the terminal for hours. */
function warnNow(text: string): void {
  process.stderr.write(`warning: ${text}\n`);
}

/** Gets Claude Code signed in in a running container, or says how to when nothing does. */
function signClaudeIn(
  { id }: Container,
  cwd: string,
  config: Config,
  harnesses: ReadonlyMap<string, Harness>,
): void {
  const signIn = [
    harnesses,
    config.devcontainer ?? {},
    declaredVariables(config.env, process.env),
    process.env,
  ] as const;
  const claude = harnesses.get("claude");
  // Not for the host's Claude Code settings: only weka up copies those.
  if (claude && claudeIsSignedIn(...signIn)) {
    const folder = workspaceFolder(cwd);
    skipClaudeLogin({ id, cwd, folder }, claude, warnNow);
  } else if (!isSignedIn(...signIn) && !hasSavedLogin(id, cwd)) {
    warnNow(TOKEN_HINT);
  }
}

/** Runs a harness from the target's own weka.json, starting the container if needed. */
export async function runHarness(
  name: string,
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  try {
    const target = openTarget(context, parsed);
    const { file, config } = loadTarget(target.entry, context);
    const harnesses = resolveHarnesses(config.harnesses);
    const harness = harnesses.get(name);
    if (harness === undefined) {
      throw new Error(`${file} has no harness called '${name}'`);
    }
    const { container, started } = await ensureRunning(
      target,
      parsed,
      context,
      warnNow,
    );
    const session = sessionFor(config, target.entry.path);
    if (started !== undefined) {
      // Not on stdout, which is the harness's own.
      process.stderr.write(started);
    } else {
      const { path } = target.entry;
      startSigner(container.id, path, "keep", session.githubLogin);
      if (name === "claude") {
        signClaudeIn(container, path, config, harnesses);
      }
    }
    const program = harness.command[0] ?? name;
    const missing = `weka ${name}: '${program}' isn't in the dev container. Install it in the image that ${file} uses, then run 'weka up'.`;
    return runIn(target, container, session, [
      "sh",
      "-c",
      RUN_OR_EXPLAIN,
      missing,
      ...harness.command,
      ...parsed.rest,
    ]);
  } catch (error) {
    return failure(name, error);
  }
}

/** Throws when VS Code's `code` command can't be run. */
export function requireCode(): void {
  if (!defaultRunner("code", ["--version"]).ok) {
    throw new Error(
      "VS Code's 'code' command isn't on PATH. Install VS Code (https://code.visualstudio.com). On macOS, then run 'Shell Command: Install 'code' command in PATH' from its Command Palette.",
    );
  }
}

/** Opens the target in VS Code. `checkStale` is as for ensureRunning. */
export async function codeWorktree(
  parsed: Parsed,
  context: Context,
  { checkStale = false } = {},
): Promise<RunResult> {
  let warnings = "";
  const warn = (text: string): void => {
    warnings += `warning: ${text}\n`;
  };
  try {
    requireCode();
    const target = openTarget(context, parsed);
    const { entry, key } = target;
    const { container, started } = await ensureRunning(
      target,
      parsed,
      context,
      warn,
      { checkStale },
    );
    const { config } = loadTarget(entry, context);
    const session = sessionFor(config, entry.path);
    if (started === undefined) {
      startSigner(container.id, entry.path, "keep", session.githubLogin);
      // For a container that was already running. up does it for the others.
      const project = composeProjectName(key.repo, key.worktree);
      const env = { ...process.env, ...projectEnv(project) };
      addKnownHosts(entry.path, container.id, env, warn);
    }
    keepNetworkLimited(container.id, entry.path, session.limits, warnNow);
    const uri = devContainerUri(
      editorHostPath(entry.path),
      workspaceFolder(entry.path),
    );
    const result = exec("code", ["--folder-uri", uri], {
      cwd: entry.path,
      // The Dev Containers extension finds a Compose project as the CLI does,
      // and VS Code gives a new window this environment.
      env: {
        ...projectEnv(composeProjectName(key.repo, key.worktree)),
        ...session.env,
      },
      output: "stream",
    });
    if (!result.ok) {
      throw new Error(
        `code failed: ${result.stderr || `exit code ${result.status}`}`,
      );
    }
    return {
      exitCode: 0,
      stdout: `${started ?? ""}Opened ${entry.label} in VS Code.\n`,
      stderr: warnings,
    };
  } catch (error) {
    return failure("code", error, warnings);
  }
}

/** `weka code`, which first recreates a dev container that is out of date. */
export function codeCommand(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  return codeWorktree(parsed, context, { checkStale: true });
}

/** `weka shell`, which first starts or recreates the dev container as needed. */
export async function shellCommand(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  try {
    const target = openTarget(context, parsed);
    const { started } = await ensureRunning(target, parsed, context, warnNow, {
      checkStale: true,
    });
    // Not on stdout, which is the shell's own.
    if (started !== undefined) process.stderr.write(started);
  } catch (error) {
    return failure("shell", error);
  }
  return shellWorktree(parsed, context);
}

/** `weka code` for a dev container that `weka up` has started. */
async function codeAfterUp(
  parsed: Parsed,
  context: Context,
  started: RunResult,
  command: (name: string) => string,
): Promise<RunResult> {
  const opened = await codeWorktree(parsed, context);
  const retry =
    opened.exitCode === 0
      ? ""
      : `The dev container was kept. Fix the problem, then run '${command("code")}'.\n`;
  return {
    exitCode: opened.exitCode,
    stdout: `${started.stdout}${opened.stdout}`,
    stderr: `${started.stderr}${opened.stderr}${retry}`,
  };
}

/** `weka shell` for a dev container that `weka up` has started, once `before` is printed. */
export function shellAfterUp(
  parsed: Parsed,
  context: Context,
  before: RunResult,
  command: (name: string) => string,
): RunResult {
  // Written now, because the shell takes over the terminal.
  process.stdout.write(before.stdout);
  process.stderr.write(before.stderr);
  const shell = shellWorktree(parsed, context);
  // Only weka's own failure has a message. The shell prints its own.
  if (shell.stderr === "") return shell;
  return {
    ...shell,
    stderr: `${shell.stderr}The dev container was kept. Fix the problem, then run '${command("shell")}'.\n`,
  };
}

/**
 * `weka up`, and once the dev container has started, `weka code` with --code and
 * `weka shell` with --shell.
 */
export async function upCommand(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  const code = parsed.flags.includes("--code");
  const shell = parsed.flags.includes("--shell");
  if (!code && !shell) return upWorktree(parsed, context);
  try {
    // Before anything starts, because starting a container takes a while.
    if (code) requireCode();
  } catch (error) {
    return failure("up", error);
  }
  const started = await upWorktree(parsed, context);
  if (started.exitCode !== 0) return started;
  // A no to recreating it leaves it as it was, which may be stopped. weka code
  // would start it, and ask the same question again.
  const target = findTarget(context, parsed);
  if (ownContainer(target)?.running !== true) {
    const skipped = [code && "VS Code", shell && "a shell"]
      .filter(Boolean)
      .join(" or ");
    return {
      exitCode: 1,
      stdout: started.stdout,
      stderr: `${started.stderr}weka up: didn't open ${skipped}, because the dev container for ${target.entry.label} isn't running.\n`,
    };
  }
  // Quoted when it has a space, so that it stays one argument.
  const names = parsed.positionals.map((name) =>
    /\s/.test(name) ? `"${name}"` : name,
  );
  const command = (name: string): string => ["weka", name, ...names].join(" ");
  const rest = { ...parsed, flags: [] };
  const opened = code
    ? await codeAfterUp(rest, context, started, command)
    : started;
  if (!shell || opened.exitCode !== 0) return opened;
  return shellAfterUp(rest, context, opened, command);
}
