// Opens a pull request that bumps the version, and the minimum version in this
// repository's own weka.json to match. When it merges, the Release
// workflow (scripts/publish.mts) tags it, stages it on npm and creates the
// GitHub release.
//
// Usage: node scripts/release.mts <major|minor|patch|premajor|preminor|prepatch|prerelease|x.y.z> [--dry-run]
//
// The tests are left to CI, which runs them on the pull request.
//
// With --dry-run it runs the type check and the linter, bumps the versions,
// regenerates schema.json, packs the package with `npm publish --dry-run` and
// then restores the files it changed. Nothing is committed or pushed.
import { readFileSync, writeFileSync } from "node:fs";

import { exec, fail as failWith, quiet, readPackageField } from "./lib.mts";
import { setMinimumVersion } from "./minimum-version.mts";

const BUMPS = new Set([
  "major",
  "minor",
  "patch",
  "premajor",
  "preminor",
  "prepatch",
  "prerelease",
]);
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const MAIN = "main";
/** The files a release changes. */
const RELEASE_FILES = [
  "package.json",
  "package-lock.json",
  "schema.json",
  "weka.json",
];

const fail: (message: string) => never = (message) =>
  failWith("release", message);

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const bump = args.find((arg) => !arg.startsWith("--"));

if (bump === undefined || !(BUMPS.has(bump) || SEMVER.test(bump))) {
  fail(
    `expected one of ${[...BUMPS].join(", ")} or an explicit x.y.z version, got '${bump ?? ""}'`,
  );
}

// Preflight: start from a clean, up-to-date main.
if (quiet("git", ["status", "--porcelain"]) !== "") {
  fail("the working tree has uncommitted changes");
}
const branch = quiet("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
if (branch !== MAIN) {
  if (dryRun) {
    console.warn(
      `release: on '${branch}', not '${MAIN}' (allowed for --dry-run)`,
    );
  } else {
    fail(`releases must start from '${MAIN}', not '${branch}'`);
  }
} else {
  exec("git", ["fetch", "--quiet", "origin", MAIN]);
  if (
    quiet("git", ["rev-parse", "HEAD"]) !==
    quiet("git", ["rev-parse", `origin/${MAIN}`])
  ) {
    fail(`local '${MAIN}' is not the same as origin; run git pull --ff-only`);
  }
}

exec("npm", ["run", "typecheck"]);
exec("npm", ["run", "lint"]);

const previous = readPackageField("version");
exec("npm", ["version", bump, "--no-git-tag-version"]);
const version = readPackageField("version");
const tag = `v${version}`;
const releaseBranch = `release/${tag}`;
console.log(`release: ${previous} -> ${version}`);

// Build up front so npm can see the bin file when it validates package.json,
// then catch packaging problems before anything is pushed. The schema's $id
// contains the version, so it is regenerated after the bump.
let packed = false;
try {
  writeFileSync(
    "weka.json",
    setMinimumVersion(readFileSync("weka.json", "utf8"), version),
  );
  exec("npm", ["run", "build"]);
  exec("npm", ["run", "schema"]);
  exec("npm", ["publish", "--dry-run"]);
  packed = true;
} finally {
  if (dryRun || !packed) {
    exec("git", ["checkout", "--", ...RELEASE_FILES]);
  }
}

if (dryRun) {
  console.log(
    `release: dry run done; would open a pull request from ${releaseBranch}`,
  );
} else {
  exec("git", ["switch", "--create", releaseBranch]);
  exec("git", [
    "commit",
    "--message",
    `Release ${tag}`,
    "--",
    ...RELEASE_FILES,
  ]);
  exec("git", ["push", "--set-upstream", "origin", releaseBranch]);
  exec("gh", [
    "pr",
    "create",
    "--base",
    MAIN,
    "--head",
    releaseBranch,
    "--title",
    `Release ${tag}`,
    "--body",
    `Bumps the version to ${version}. Merging this runs the Release workflow, which tags ${tag}, stages the package on npm and creates the GitHub release. Then approve the staged version on npmjs.com.`,
  ]);
  exec("git", ["switch", MAIN]);
  console.log(`release: opened the pull request for ${tag}`);
}
