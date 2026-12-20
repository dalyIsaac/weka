// Publishes the version in package.json, if it hasn't been released yet: tags
// the current commit, stages the package on npm and creates the GitHub release.
// The Release workflow runs this when a version bump is merged to main.
//
// A version counts as released once its GitHub release exists, so re-running
// this after a failure picks up where it stopped.
//
// Usage: node scripts/publish.mts
import {
  exec,
  fail as failWith,
  quiet,
  readPackageField,
  succeeds,
} from "./lib.mts";

const fail: (message: string) => never = (message) =>
  failWith("publish", message);

const name = readPackageField("name");
const version = readPackageField("version");
const tag = `v${version}`;

if (succeeds("gh", ["release", "view", tag])) {
  console.log(`publish: ${tag} is already released; nothing to do`);
  process.exit(0);
}

exec("git", ["fetch", "--quiet", "--force", "--tags", "origin"]);
const head = quiet("git", ["rev-parse", "HEAD"]);
if (succeeds("git", ["rev-parse", "--quiet", "--verify", `refs/tags/${tag}`])) {
  const tagged = quiet("git", ["rev-parse", `${tag}^{commit}`]);
  if (tagged !== head) {
    fail(`tag ${tag} already points at ${tagged}, not ${head}`);
  }
} else {
  exec("git", ["tag", tag]);
  exec("git", ["push", "origin", `refs/tags/${tag}`]);
}

// Build up front so npm can see the bin file when it validates package.json.
exec("npm", ["run", "build"]);

// Access comes from publishConfig. Trusted publishing adds provenance itself.
// The version goes live once a maintainer approves it on npmjs.com.
exec("npm", ["stage", "publish"]);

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

console.log(`publish: staged ${name}@${version}; approve it on npmjs.com`);
