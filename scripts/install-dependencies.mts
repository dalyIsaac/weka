// Runs `npm ci` in this checkout, unless node_modules is already up to date.
// The setup-local-weka scripts call it, so it can't import any packages.
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { exec, fail } from "./lib.mts";

/** When a file last changed, or undefined if it doesn't exist. */
function changedAt(path: string): number | undefined {
  return statSync(path, { throwIfNoEntry: false })?.mtimeMs;
}

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

// npm writes this file at the end of every install.
const installed = changedAt("node_modules/.package-lock.json");
const wanted = changedAt("package-lock.json");
if (installed === undefined || (wanted !== undefined && wanted > installed)) {
  try {
    exec("npm", ["ci"]);
  } catch {
    fail("setup-local-weka", "npm ci failed, so weka wasn't set up");
  }
}
