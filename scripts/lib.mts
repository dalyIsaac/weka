import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { applyEdits, modify } from "jsonc-parser";

/** Runs a command with the terminal attached, echoing it first. Throws if it fails. */
export function exec(command: string, args: readonly string[]): void {
  console.log(`$ ${[command, ...args].join(" ")}`);
  execFileSync(command, args, {
    // Inherit the terminal so interactive prompts work.
    stdio: "inherit",
    // npm is a .cmd shim on Windows, which can only be spawned through a shell.
    // Every argument passed here is a fixed string or a validated version.
    shell: process.platform === "win32" && command === "npm",
  });
}

/** Runs a command and returns its trimmed stdout. Throws if it fails. */
export function quiet(command: string, args: readonly string[]): string {
  return execFileSync(command, args, { encoding: "utf8" }).trim();
}

/** Runs a command silently and reports whether it succeeded. */
export function succeeds(command: string, args: readonly string[]): boolean {
  return spawnSync(command, args, { stdio: "ignore" }).status === 0;
}

export function fail(script: string, message: string): never {
  console.error(`${script}: ${message}`);
  process.exit(1);
}

export function readPackageField(field: "name" | "version"): string {
  const pkg: unknown = JSON.parse(readFileSync("package.json", "utf8"));
  const value: unknown =
    typeof pkg === "object" && pkg !== null
      ? Reflect.get(pkg, field)
      : undefined;
  if (typeof value !== "string") {
    throw new TypeError(`package.json has no ${field}`);
  }
  return value;
}

/** Sets `minimumVersion` in the text of a weka.json, keeping its comments and layout. */
export function setMinimumVersion(text: string, version: string): string {
  return applyEdits(text, modify(text, ["minimumVersion"], version, {}));
}
