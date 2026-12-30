import { statSync } from "node:fs";
import { join } from "node:path";

import { runDevcontainer } from "./devcontainer-cli.mts";
import { isLinuxCode } from "./editor-path.mts";
import { exec, type Exec } from "./exec.mts";

/** Makes an empty known_hosts for the container's user, unless there is one. */
const ADD_KNOWN_HOSTS =
  "mkdir -p -m 700 ~/.ssh && [ -e ~/.ssh/known_hosts ] || : >~/.ssh/known_hosts";

/** Whether the known_hosts of the Windows user is an empty file. */
export function windowsKnownHostsIsEmpty(run: Exec = exec): boolean {
  const profile = run("cmd.exe", ["/c", "echo %USERPROFILE%"]);
  if (!profile.ok) return false;
  const home = run("wslpath", ["-u", profile.stdout]);
  if (!home.ok) return false;
  const file = join(home.stdout, ".ssh", "known_hosts");
  return statSync(file, { throwIfNoEntry: false })?.size === 0;
}

/**
 * Works around a bug of the Dev Containers extension. When VS Code on Windows
 * copies an empty known_hosts into a container in WSL, the extension ends its
 * own connection, so the first window fails to open. It doesn't copy one into a
 * container that has one. `env` is what finds the container's Compose project.
 */
export function addKnownHosts(
  worktree: string,
  id: string | undefined,
  env: NodeJS.ProcessEnv,
  warn: (text: string) => void,
): void {
  if (id === undefined) return;
  if (!process.env["WSL_DISTRO_NAME"] || isLinuxCode(exec)) return;
  if (!windowsKnownHostsIsEmpty()) return;
  const result = runDevcontainer(
    ["exec", "--container-id", id, "--workspace-folder", "."].concat(
      "--",
      "sh",
      "-c",
      ADD_KNOWN_HOSTS,
    ),
    { cwd: worktree, env },
  );
  if (!result.ok) {
    warn(
      `couldn't add ~/.ssh/known_hosts to the dev container, so VS Code's first window may fail to connect. ${result.stderr}`,
    );
  }
}
