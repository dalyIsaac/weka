// Fails when package.json has a dependency without an exact version.
import { readFileSync } from "node:fs";

import { fail } from "./lib.mts";

const FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
] as const;

/**
 * A full version, such as 1.2.3 or 1.2.3-beta.1, also of a package under
 * another name, as npm:name@1.2.3. No range, tag or URL.
 */
const EXACT_VERSION =
  /^(?:npm:(?:@[^/@]+\/)?[^/@]+@)?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** Lists each dependency in `pkg` that has no exact version, as `field: name@version`. */
export function findUnpinned(pkg: object): string[] {
  return FIELDS.flatMap((field) => {
    const dependencies: unknown = Reflect.get(pkg, field);
    if (typeof dependencies !== "object" || dependencies === null) return [];
    return Object.entries(dependencies)
      .filter(([, version]) => !EXACT_VERSION.test(String(version)))
      .map(([name, version]) => `${field}: ${name}@${String(version)}`);
  });
}

if (import.meta.main) {
  const pkg: object = JSON.parse(readFileSync("package.json", "utf8"));
  const unpinned = findUnpinned(pkg);
  if (unpinned.length > 0) {
    fail(
      "check-pins",
      `these dependencies need an exact version:\n${unpinned.map((line) => `  ${line}`).join("\n")}`,
    );
  }
  console.log("every dependency has an exact version");
}
