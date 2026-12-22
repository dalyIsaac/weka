import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

/** A POSIX shell: `sh`, or on Windows the one that comes with Git. Undefined when there is none. */
export function findSh(): string | undefined {
  if (process.platform !== "win32") return "sh";
  const { stdout } = spawnSync("git", ["--exec-path"], { encoding: "utf8" });
  // <Git>/mingw64/libexec/git-core
  const sh = resolve((stdout ?? "").trim(), "../../../usr/bin/sh.exe");
  return existsSync(sh) ? sh : undefined;
}

/**
 * A command that prints the arguments put after it, each followed by a NUL. It
 * uses sh's own printf, because the uutils one drops a `--`.
 */
export const PRINT_WORDS = ["sh", "-c", 'printf "%s\\0" "$@"', "sh"];

/** Runs a script made by singleLineScript from PRINT_WORDS and arguments, and returns those. */
export function printedWords(sh: string, script: string): string[] {
  // On stdin, because Git's sh.exe turns `\\` in an argument into `\`.
  const result = spawnSync(sh, ["-s"], { encoding: "utf8", input: script });
  assert.equal(result.status, 0, `${script}\n${result.stderr}`);
  return result.stdout.split("\0").slice(0, -1);
}
