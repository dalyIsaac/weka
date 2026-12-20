// Bumps the version, tags it, pushes, publishes to npm and creates a GitHub release.
//
// Usage: node scripts/release.mts <major|minor|patch|premajor|preminor|prepatch|prerelease|x.y.z> [--dry-run] [--stage]
//
// With --stage it runs `npm stage publish` instead of `npm publish`. The new
// version only goes live after a maintainer approves it on npmjs.com with 2FA.
//
// With --dry-run it runs the checks, bumps the version, packs the package with
// `npm publish --dry-run` and then restores package.json and package-lock.json.
// Nothing is committed, pushed or published.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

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
const RELEASE_BRANCH = "main";

function exec(command: string, args: readonly string[]): void {
  console.log(`$ ${[command, ...args].join(" ")}`);
  execFileSync(command, args, {
    // Inherit the terminal so interactive prompts work, such as npm's 2FA
    // web login, which fails with EOTP when stdout is not a TTY.
    stdio: "inherit",
    // npm is a .cmd shim on Windows, which can only be spawned through a shell.
    // Every argument passed here is a fixed string or a validated version.
    shell: process.platform === "win32" && command === "npm",
  });
}

function quiet(command: string, args: readonly string[]): string {
  return execFileSync(command, args, { encoding: "utf8" }).trim();
}

function fail(message: string): never {
  console.error(`release: ${message}`);
  process.exit(1);
}

function readPackageField(field: "name" | "version"): string {
  const pkg: unknown = JSON.parse(readFileSync("package.json", "utf8"));
  if (typeof pkg !== "object" || pkg === null || !(field in pkg)) {
    return fail(`package.json has no ${field}`);
  }
  const value: unknown = Reflect.get(pkg, field);
  if (typeof value !== "string") {
    return fail(`package.json has no ${field}`);
  }
  return value;
}

function readVersion(): string {
  return readPackageField("version");
}

const packageName = readPackageField("name");

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const stage = args.includes("--stage");
const bump = args.find((arg) => !arg.startsWith("--"));

if (bump === undefined || !(BUMPS.has(bump) || SEMVER.test(bump))) {
  fail(
    `expected one of ${[...BUMPS].join(", ")} or an explicit x.y.z version, got '${bump ?? ""}'`,
  );
}

// Preflight: release only a clean, up-to-date main.
if (quiet("git", ["status", "--porcelain"]) !== "") {
  fail("the working tree has uncommitted changes");
}
const branch = quiet("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
if (branch !== RELEASE_BRANCH) {
  if (dryRun) {
    console.warn(
      `release: on '${branch}', not '${RELEASE_BRANCH}' (allowed for --dry-run)`,
    );
  } else {
    fail(`releases must be made from '${RELEASE_BRANCH}', not '${branch}'`);
  }
} else {
  exec("git", ["fetch", "--quiet", "origin", RELEASE_BRANCH]);
  if (
    quiet("git", ["rev-parse", "HEAD"]) !==
    quiet("git", ["rev-parse", `origin/${RELEASE_BRANCH}`])
  ) {
    fail(`local '${RELEASE_BRANCH}' is not the same as origin`);
  }
}

exec("npm", ["run", "typecheck"]);
exec("npm", ["run", "lint"]);
exec("npm", ["test"]);

const previous = readVersion();
exec("npm", ["version", bump, "--no-git-tag-version"]);
const version = readVersion();
const tag = `v${version}`;
console.log(`release: ${previous} -> ${version}`);

// Build up front so npm can see the bin file when it validates package.json.
exec("npm", ["run", "build"]);

if (dryRun) {
  try {
    exec("npm", ["publish", "--dry-run"]);
  } finally {
    exec("git", ["checkout", "--", "package.json", "package-lock.json"]);
  }
  console.log(
    `release: dry run done; would commit, tag ${tag}, push, publish and create a release`,
  );
  process.exit(0);
}

exec("git", [
  "commit",
  "--message",
  `Release ${tag}`,
  "--",
  "package.json",
  "package-lock.json",
]);
exec("git", ["tag", "--annotate", tag, "--message", `Release ${tag}`]);

// Catch packaging problems before anything leaves this machine.
exec("npm", ["publish", "--dry-run"]);

exec("git", ["push", "--atomic", "origin", `HEAD:${RELEASE_BRANCH}`, tag]);

// Access comes from publishConfig. Trusted publishing adds provenance itself.
exec("npm", stage ? ["stage", "publish"] : ["publish"]);

const prerelease = version.includes("-") ? ["--prerelease"] : [];
exec("gh", [
  "release",
  "create",
  tag,
  "--verify-tag",
  "--generate-notes",
  "--title",
  tag,
  ...prerelease,
]);

console.log(
  stage
    ? `release: staged ${packageName}@${version}; approve it on npmjs.com to publish it`
    : `release: published ${packageName}@${version}`,
);
