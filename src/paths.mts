import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

/**
 * One identity for a file or folder however it is reached: absolute, with
 * symlinks resolved when it exists, and case-folded on Windows and macOS.
 */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const real = existsSync(absolute) ? realpathSync.native(absolute) : absolute;
  const caseInsensitive =
    process.platform === "win32" || process.platform === "darwin";
  return caseInsensitive ? real.toLowerCase() : real;
}
