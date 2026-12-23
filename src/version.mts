import { readFileSync } from "node:fs";

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

/** Source of the pattern, for use in the JSON Schema. Build metadata is not allowed. */
export const SEMVER_PATTERN = SEMVER.source;

export interface Version {
  major: bigint;
  minor: bigint;
  patch: bigint;
  prerelease: string[];
}

export function parseVersion(text: string): Version | undefined {
  const match = SEMVER.exec(text);
  if (match === null) return undefined;
  const [, major = "0", minor = "0", patch = "0", prerelease] = match;
  return {
    major: BigInt(major),
    minor: BigInt(minor),
    patch: BigInt(patch),
    prerelease: prerelease === undefined ? [] : prerelease.split("."),
  };
}

function compareIdentifiers(a: string, b: string): number {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) {
    const x = BigInt(a);
    const y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  // Numeric identifiers sort before alphanumeric ones.
  if (aNumeric) return -1;
  if (bNumeric) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compares two versions by semver precedence: negative, zero or positive. */
function compareVersions(a: Version, b: Version): number {
  // The numeric parts are bigints, so versions beyond Number.MAX_SAFE_INTEGER compare exactly.
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    // A release sorts after any prerelease of the same version.
    return b.prerelease.length - a.prerelease.length;
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const order = compareIdentifiers(x, y);
    if (order !== 0) return order;
  }
  return 0;
}

/** True when `version` is older than `minimum`. Both must be valid semver. */
export function isOlderThan(version: string, minimum: string): boolean {
  const a = parseVersion(version);
  const b = parseVersion(minimum);
  if (a === undefined) throw new Error(`invalid version '${version}'`);
  if (b === undefined) throw new Error(`invalid version '${minimum}'`);
  return compareVersions(a, b) < 0;
}

/** The version of this weka package. */
export function getVersion(): string {
  const pkgUrl = new URL("../package.json", import.meta.url);
  const pkg: unknown = JSON.parse(readFileSync(pkgUrl, "utf8"));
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
