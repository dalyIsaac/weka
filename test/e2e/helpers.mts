import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root, two folders above this file. */
export const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
export const FIXTURE_REPO = join(REPO_ROOT, "test", "fixtures", "repo");
export const DIST_CLI = join(REPO_ROOT, "dist", "cli.mjs");
export const ROOT_SCHEMA = join(REPO_ROOT, "schema.json");

export const UPGRADE_COMMAND = "npm install --global @dalyisaac/weka@latest";

export interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function newestMtime(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const mtime = entry.isDirectory()
      ? newestMtime(path)
      : statSync(path).mtimeMs;
    newest = Math.max(newest, mtime);
  }
  return newest;
}

/**
 * Builds dist/ with the TypeScript compiler when dist/cli.mjs is missing or
 * older than anything in src/, package.json or the tsconfig files. Runs tsc directly so it works on Windows,
 * macOS and Linux without a shell.
 */
export function ensureBuilt(): void {
  if (existsSync(DIST_CLI)) {
    const inputs = ["package.json", "tsconfig.build.json", "tsconfig.json"]
      .map((name) => join(REPO_ROOT, name))
      .filter((path) => existsSync(path))
      .map((path) => statSync(path).mtimeMs);
    const newest = Math.max(newestMtime(join(REPO_ROOT, "src")), ...inputs);
    if (statSync(DIST_CLI).mtimeMs >= newest) return;
  }
  const tsc = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
  const result = spawnSync(
    process.execPath,
    [tsc, "-p", "tsconfig.build.json"],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `build failed (status ${result.status}):\n${result.stdout}${result.stderr}`,
    );
  }
}

/** Runs a shell command line. Used for npm, which is npm.cmd on Windows. */
export function shell(
  command: string,
  cwd: string,
  timeout?: number,
): CliResult {
  const result = spawnSync(command, {
    cwd,
    shell: true,
    encoding: "utf8",
    timeout,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

let testStateDir: string | undefined;

/**
 * `env` with WEKA_STATE_DIR pointing at a temporary folder, so tests never touch
 * the developer's port registry. One folder per test process, removed when it
 * exits. A WEKA_STATE_DIR that the caller set is kept, but one inherited from the
 * developer's shell is not.
 */
export function withStateDir(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const given = env["WEKA_STATE_DIR"];
  if (given && given !== process.env["WEKA_STATE_DIR"]) return env;
  if (testStateDir === undefined) {
    const dir = makeTempDir("weka-state-");
    process.on("exit", () => removeDir(dir));
    testStateDir = dir;
  }
  return { ...env, WEKA_STATE_DIR: testStateDir };
}

/** Runs the built CLI with the given arguments in `cwd`, optionally with its own environment and stdin. */
export function runCli(
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  input?: string,
): CliResult {
  const result = spawnSync(process.execPath, [DIST_CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: withStateDir(env),
    input,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** Runs `git` with the given arguments in `cwd`; throws when it fails. */
export function git(cwd: string, args: readonly string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

/** A fresh, empty temporary directory. Remove it with removeDir. */
export function makeTempDir(prefix = "weka-e2e-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeDir(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

/**
 * Copies the fixture repository into a fresh temporary directory and runs
 * `git init` there. The fixture itself is never modified.
 */
export function copyFixture(): string {
  const dir = makeTempDir();
  cpSync(FIXTURE_REPO, dir, { recursive: true });
  git(dir, ["init", "-q"]);
  return dir;
}

/** An empty temporary git repository. */
export function emptyRepo(): string {
  const dir = makeTempDir();
  git(dir, ["init", "-q"]);
  return dir;
}

/**
 * A temporary folder with a stub executable for each name. Each stub prints a
 * fake version and exits 0. Remove it with removeDir.
 */
export function makeStubTools(names: readonly string[]): string {
  const dir = makeTempDir("weka-stubs-");
  for (const name of names) {
    if (process.platform === "win32") {
      writeText(
        join(dir, `${name}.cmd`),
        `@echo off\r\necho ${name} 0.0.0-stub\r\nexit /b 0\r\n`,
      );
    } else {
      const file = join(dir, name);
      writeText(file, `#!/bin/sh\necho "${name} 0.0.0-stub"\nexit 0\n`);
      chmodSync(file, 0o755);
    }
  }
  return dir;
}

/** A copy of the current environment with `dir` first on PATH, whatever the platform calls the variable. */
export function envWithPathFirst(dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  const rest = key === undefined ? undefined : env[key];
  if (key !== undefined) delete env[key];
  env.PATH = rest ? `${dir}${delimiter}${rest}` : dir;
  return env;
}

export function readText(path: string): string {
  return readFileSync(path, "utf8");
}

export function writeText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** The version in this package's package.json. */
export function packageVersion(): string {
  const pkg: unknown = JSON.parse(
    readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
  );
  if (
    typeof pkg !== "object" ||
    pkg === null ||
    !("version" in pkg) ||
    typeof pkg.version !== "string"
  ) {
    throw new Error("package.json has no version");
  }
  return pkg.version;
}

/** A map from each file under `dir` (relative, with `/` separators) to the SHA-256 of its bytes. */
export function hashTree(dir: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const name = `${prefix}${entry.name}`;
      if (entry.isDirectory()) walk(path, `${name}/`);
      else {
        hashes[name] = createHash("sha256")
          .update(readFileSync(path))
          .digest("hex");
      }
    }
  };
  walk(dir, "");
  return hashes;
}
