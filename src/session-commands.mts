import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  DEVCONTAINER_DIR,
  DEVCONTAINER_FILE,
  failure,
  findTarget,
  requireTools,
  up,
  type Target,
} from "./container-commands.mts";
import { findContainers, projectEnv, type Container } from "./container.mts";
import { composeProjectName } from "./devcontainer-config.mts";
import { exec } from "./exec.mts";
import { defaultRunner } from "./prerequisites.mts";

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

/** `text` as one single-quoted word for a POSIX shell. */
function quote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/**
 * A POSIX shell script on one line that runs `args`, which may have line
 * breaks. printf makes those, as $1 (a newline, then a dot, because `$(...)`
 * drops trailing newlines) and $2 (a carriage return). They aren't variables,
 * which could change one in the command's environment.
 */
export function singleLineScript(args: readonly string[]): string {
  const words = args.map((arg) =>
    quote(arg).replaceAll("\n", `'"\${1%.}"'`).replaceAll("\r", `'"$2"'`),
  );
  // `exec` would read a name that starts with a dash as an option.
  const run = args[0]?.startsWith("-") ? "" : "exec ";
  return `set -- "$(printf '\\n.')" "$(printf '\\r')"; ${run}${words.join(" ")}`;
}

/**
 * What to pass to `devcontainer exec` so that `args` run in the container.
 * They go as they are, except on Windows when one has a line break, which
 * devcontainer.cmd can't take.
 */
export function containerCommand(
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== "win32" || !args.some((arg) => /[\r\n]/.test(arg))) {
    return [...args];
  }
  return ["sh", "-c", singleLineScript(args)];
}

/** Finds the worktree and checks that its folder is there and that the tools work. */
function openTarget(context: Context, input: string | undefined): Target {
  const target = findTarget(context, input);
  if (!existsSync(target.entry.path)) {
    throw new Error(`the folder ${target.entry.path} is missing`);
  }
  requireTools(["docker", "devcontainer"]);
  return target;
}

function ownContainer({ key, entry }: Target): Container | undefined {
  return findContainers(key, entry.path)[0];
}

/** Runs `args` in the target's container, with weka's own stdin, stdout and stderr. */
function runInside(
  command: string,
  parsed: Parsed,
  context: Context,
  args: readonly string[],
): RunResult {
  try {
    const target = openTarget(context, parsed.positionals[0]);
    const { entry, key } = target;
    const container = ownContainer(target);
    if (container?.running !== true) {
      throw new Error(
        container === undefined
          ? `${entry.name} has no dev container. Create it with 'weka up ${entry.name}'.`
          : `the dev container for ${entry.name} isn't running. Start it with 'weka up ${entry.name}'.`,
      );
    }
    const result = exec(
      "devcontainer",
      [
        "exec",
        "--container-id",
        container.id,
        "--workspace-folder",
        ".",
        // Without it, the CLI reads a command that starts with a dash as an option.
        "--",
        ...containerCommand(args),
      ],
      {
        cwd: entry.path,
        env: projectEnv(composeProjectName(key.repo, key.worktree)),
        output: "inherit",
      },
    );
    if (result.status === undefined) {
      throw new Error(
        `devcontainer exec failed: ${result.stderr || "it was stopped"}`,
      );
    }
    return { exitCode: result.status, stdout: "", stderr: "" };
  } catch (error) {
    return failure(command, error);
  }
}

export function execWorktree(parsed: Parsed, context: Context): RunResult {
  return runInside("exec", parsed, context, parsed.rest);
}

export function shellWorktree(parsed: Parsed, context: Context): RunResult {
  return runInside("shell", parsed, context, ["sh", "-c", LOGIN_SHELL]);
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

/** Where the generated devcontainer.json puts the worktree in the container. */
function workspaceFolder(worktree: string): string {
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
  const folder: unknown =
    typeof config === "object" && config !== null
      ? Reflect.get(config, "workspaceFolder")
      : undefined;
  if (typeof folder !== "string") {
    throw new Error(
      `${path} has no workspaceFolder. Run 'weka up' to generate it again.`,
    );
  }
  return folder;
}

export async function codeWorktree(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  let warnings = "";
  try {
    if (!defaultRunner("code", ["--version"]).ok) {
      throw new Error(
        "VS Code's 'code' command isn't on PATH. Install VS Code (https://code.visualstudio.com). On macOS, then run 'Shell Command: Install 'code' command in PATH' from its Command Palette.",
      );
    }
    const target = openTarget(context, parsed.positionals[0]);
    const { entry, key } = target;
    let stdout = "";
    if (ownContainer(target)?.running !== true) {
      // Written now, because starting it can take minutes and shows its own output.
      process.stderr.write(
        `The dev container for ${entry.name} isn't running, so weka is starting it.\n`,
      );
      stdout = await up({ ...parsed, flags: [] }, context, (text) => {
        warnings += `warning: ${text}\n`;
      });
      if (ownContainer(target)?.running !== true) {
        throw new Error(`the dev container for ${entry.name} isn't running`);
      }
    }
    const uri = devContainerUri(entry.path, workspaceFolder(entry.path));
    const result = exec("code", ["--folder-uri", uri], {
      cwd: entry.path,
      // The Dev Containers extension finds a Compose project as the CLI does,
      // and VS Code gives a new window this environment.
      env: projectEnv(composeProjectName(key.repo, key.worktree)),
      output: "stream",
    });
    if (!result.ok) {
      throw new Error(
        `code failed: ${result.stderr || `exit code ${result.status}`}`,
      );
    }
    return {
      exitCode: 0,
      stdout: `${stdout}Opened ${entry.name} in VS Code.\n`,
      stderr: warnings,
    };
  } catch (error) {
    return failure("code", error, warnings);
  }
}
