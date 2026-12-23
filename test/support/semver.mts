/**
 * An independent reading of semver precedence, written out separately from
 * src/version.mts: numbers compare numerically, a prerelease is below its
 * release, and identifiers compare one by one.
 */
function splitVersion(text: string): { core: number[]; pre: string[] } {
  const [main, ...pre] = text.split("-");
  const prerelease = pre.join("-");
  return {
    core: (main ?? "").split(".").map(Number),
    pre: prerelease === "" ? [] : prerelease.split("."),
  };
}

/** True when the prerelease identifier `x` has lower precedence than `y`, a different one. */
function identifierIsOlder(x: string, y: string): boolean {
  const xNumeric = /^\d+$/.test(x);
  const yNumeric = /^\d+$/.test(y);
  if (xNumeric && yNumeric) return Number(x) < Number(y);
  return xNumeric === yNumeric ? x < y : xNumeric;
}

/** True when `version` has lower precedence than `minimum`. */
export function referenceIsOlder(version: string, minimum: string): boolean {
  const a = splitVersion(version);
  const b = splitVersion(minimum);
  for (let i = 0; i < 3; i++) {
    const x = a.core[i] ?? 0;
    const y = b.core[i] ?? 0;
    if (x !== y) return x < y;
  }
  if (a.pre.length === 0) return false;
  if (b.pre.length === 0) return true;
  for (let i = 0; ; i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return y !== undefined;
    if (y === undefined) return false;
    if (x !== y) return identifierIsOlder(x, y);
  }
}
