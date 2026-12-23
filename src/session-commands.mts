import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { worktreeColour } from "./colour.mts";
import {
  DEVCONTAINER_DIR,
  DEVCONTAINER_FILE,
  failure,
  findTarget,
  ownContainer,
  requireTools,
  targetVariables,
  up,
  type Target,
} from "./container-commands.mts";
import { projectEnv } from "./container.mts";
import { runDevcontainer } from "./devcontainer-cli.mts";
import { composeProjectName } from "./devcontainer-config.mts";
import { remoteEnvOptions, sessionHostEnv } from "./env.mts";
import { exec } from "./exec.mts";
import { defaultRunner } from "./prerequisites.mts";
import { recordedName } from "./recorded-name.mts";
import { SHOW_TITLE, titleArguments } from "./title-bar.mts";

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
function openTarget(context: Context, input: string | undefined): Target {
  const target = findTarget(context, input);
  if (!existsSync(target.entry.path)) {
    throw new Error(`the folder ${target.entry.path} is missing`);
  }
  requireTools(["docker"]);
  return target;
}

/** Runs what `args` returns in the target's container, with weka's own stdin, stdout and stderr. */
function runInside(
  command: string,
  parsed: Parsed,
  context: Context,
  args: (target: Target) => readonly string[],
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
    const declared = targetVariables(entry, context);
    const result = runDevcontainer(
      [
        "exec",
        "--container-id",
        container.id,
        "--workspace-folder",
        ".",
        // Also in devcontainer.json, except for one that wasn't set when weka up wrote it.
        ...remoteEnvOptions(declared, "session"),
        // Without it, the CLI reads a command that starts with a dash as an option.
        "--",
        ...args(target),
      ],
      {
        cwd: entry.path,
        env: {
          ...projectEnv(composeProjectName(key.repo, key.worktree)),
          ...sessionHostEnv(declared),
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
      env: {
        ...projectEnv(composeProjectName(key.repo, key.worktree)),
        ...sessionHostEnv(targetVariables(entry, context)),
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
      stdout: `${stdout}Opened ${entry.name} in VS Code.\n`,
      stderr: warnings,
    };
  } catch (error) {
    return failure("code", error, warnings);
  }
}
