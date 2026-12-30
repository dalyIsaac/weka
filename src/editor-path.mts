import { exec, type Exec } from "./exec.mts";

/**
 * Whether `code` is a Linux build of VS Code, which in WSL opens its windows in
 * WSL too. The `code` in a WSL terminal of Windows' VS Code is a Linux file,
 * in a remote-cli folder, but opens its windows on Windows.
 */
export function isLinuxCode(run: Exec): boolean {
  const code = run("sh", ["-c", 'readlink -f "$(command -v code)"']);
  if (!code.ok || code.stdout.includes("/remote-cli/")) return false;
  // Windows reaches the files of a distro at \\\\wsl.localhost, and its own at C:.
  return run("wslpath", ["-w", code.stdout]).stdout.startsWith("\\\\wsl");
}

/**
 * The worktree's path as the computer that shows VS Code's window knows it. In
 * WSL that is usually Windows, where the Dev Containers extension reads a Linux
 * path as a path on C:.
 */
export function editorHostPath(
  worktree: string,
  run: Exec = exec,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!env["WSL_DISTRO_NAME"] || isLinuxCode(run)) return worktree;
  const windows = run("wslpath", ["-w", worktree]);
  if (!windows.ok) {
    throw new Error(
      `can't get the Windows path of ${worktree}: ${windows.stderr}`,
    );
  }
  return windows.stdout;
}
