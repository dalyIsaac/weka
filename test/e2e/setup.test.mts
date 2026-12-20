import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";

import { applyEdits, modify, parse } from "jsonc-parser";

import { objectOrEmpty } from "../support/json.mts";
import { checkPrerequisites } from "../../src/prerequisites.mts";
import { tempDirInsideRepoReason } from "../support/temp.mts";
import {
  DIST_CLI,
  FIXTURE_REPO,
  UPGRADE_COMMAND,
  copyFixture,
  ensureBuilt,
  git,
  hashTree,
  makeTempDir,
  readText,
  removeDir,
  runCli,
  writeText,
} from "./helpers.mts";

const created: string[] = [];

function track(dir: string): string {
  created.push(dir);
  return dir;
}

/** The clone's files, without its .git folder. */
function cloneContents(dir: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(hashTree(dir)).filter(
      ([name]) => name !== ".git" && !name.startsWith(".git/"),
    ),
  );
}

/** A file's text with CRLF line endings turned into LF. */
function lfText(path: string): string {
  return readText(path).replaceAll("\r\n", "\n");
}

/** `git` with its output returned, trimmed. */
function gitOutput(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A copy of the fixture as a local git repository with one commit. Its path is a valid clone URL. */
function fixtureRemote(minimumVersion?: string): string {
  const dir = track(copyFixture());
  if (minimumVersion !== undefined) {
    const file = join(dir, "weka.json");
    const original = readText(file);
    writeText(
      file,
      applyEdits(
        original,
        modify(original, ["minimumVersion"], minimumVersion, {}),
      ),
    );
  }
  git(dir, ["config", "user.name", "weka tests"]);
  git(dir, ["config", "user.email", "weka-tests@example.invalid"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "Fixture"]);
  return dir;
}

/** The environment with PATH replaced, whatever the platform calls the variable. */
function envWithPath(path: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") delete env[key];
  }
  env.PATH = path;
  return env;
}

// Skip the file when a prerequisite is missing: setup refuses to run without them.
const problems = checkPrerequisites();
const prerequisiteSkip =
  problems.length > 0
    ? `missing prerequisites: ${problems.join("; ")}`
    : undefined;

// Cases that need a folder outside any git repository can't run when the OS temp folder is inside one.
const outsideRepoSkip = tempDirInsideRepoReason();

before(() => {
  ensureBuilt();
});

after(() => {
  for (const dir of created) removeDir(dir);
});

// Runs whatever the prerequisites, so the file always runs at least one test.
describe("weka setup without prerequisites", () => {
  it("refuses to set up when PATH holds only node, and clones nothing", () => {
    const remote = fixtureRemote();
    const dir = track(makeTempDir());
    const result = spawnSync(process.execPath, [DIST_CLI, "setup", remote], {
      cwd: dir,
      env: envWithPath(dirname(process.execPath)),
      encoding: "utf8",
    });

    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /missing prerequisites/);
    assert.equal(existsSync(join(dir, basename(remote))), false);
  });
});

describe("weka setup", { skip: prerequisiteSkip }, () => {
  describe("from a fresh clone", () => {
    it("clones into ./<repo-name> and creates <repo-name>.worktrees beside it", () => {
      const remote = fixtureRemote();
      const name = basename(remote);
      const dir = track(makeTempDir());

      const result = runCli(dir, ["setup", remote]);

      assert.equal(result.status, 0, result.stderr);
      const clone = join(dir, name);
      assert.match(result.stdout, /Cloned into/);
      // git may check files out with CRLF line endings on Windows, so compare LF-normalised text.
      for (const file of ["weka.json", "README.md", join("src", "hello.txt")]) {
        assert.equal(
          lfText(join(clone, file)),
          lfText(join(FIXTURE_REPO, file)),
          file,
        );
      }
      assert.ok(existsSync(join(clone, ".weka", "schema.json")));
      assert.ok(existsSync(join(dir, `${name}.worktrees`)));
    });

    it("clones into the explicit <dir> and names the worktrees folder after it", () => {
      const remote = fixtureRemote();
      const dir = track(makeTempDir());

      const result = runCli(dir, ["setup", remote, "custom-dir"]);

      assert.equal(result.status, 0, result.stderr);
      assert.ok(existsSync(join(dir, "custom-dir", "weka.json")));
      assert.ok(existsSync(join(dir, "custom-dir.worktrees")));
      assert.equal(existsSync(join(dir, basename(remote))), false);
    });
  });

  describe("adopting an existing clone", () => {
    it("creates the worktrees folder beside a clone made by hand", () => {
      const remote = fixtureRemote();
      const dir = track(makeTempDir());
      const clone = join(dir, "manual");
      git(dir, ["clone", "-q", remote, clone]);
      assert.equal(existsSync(join(dir, "manual.worktrees")), false);

      const result = runCli(clone, ["setup"]);

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Adopted/);
      assert.ok(existsSync(join(dir, "manual.worktrees")));
      assert.ok(existsSync(join(clone, ".weka", "schema.json")));
    });
  });

  describe("running again on a set-up repository", () => {
    it("prints 'already set up' and changes nothing", () => {
      const remote = fixtureRemote();
      const dir = track(makeTempDir());
      const clone = join(dir, basename(remote));
      const worktrees = `${clone}.worktrees`;
      assert.equal(runCli(dir, ["setup", remote]).status, 0);

      const beforeRerun = {
        contents: cloneContents(clone),
        worktrees: hashTree(worktrees),
        head: gitOutput(clone, ["rev-parse", "HEAD"]),
        commits: gitOutput(clone, ["rev-list", "--all", "--count"]),
      };

      const withUrl = runCli(dir, ["setup", remote]);
      assert.equal(withUrl.status, 0, withUrl.stderr);
      assert.match(withUrl.stdout, /already set up/);

      const withoutUrl = runCli(clone, ["setup"]);
      assert.equal(withoutUrl.status, 0, withoutUrl.stderr);
      assert.match(withoutUrl.stdout, /already set up/);

      assert.deepEqual(cloneContents(clone), beforeRerun.contents);
      assert.deepEqual(hashTree(worktrees), beforeRerun.worktrees);
      assert.equal(gitOutput(clone, ["rev-parse", "HEAD"]), beforeRerun.head);
      assert.equal(
        gitOutput(clone, ["rev-list", "--all", "--count"]),
        beforeRerun.commits,
      );
    });
  });

  describe("errors", () => {
    it(
      "exits non-zero and mentions a URL when run with no URL outside a repository",
      { skip: outsideRepoSkip },
      () => {
        const dir = track(makeTempDir());

        const result = runCli(dir, ["setup"]);

        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /\bURL\b/i);
      },
    );

    it("refuses to run inside a linked worktree", () => {
      const remote = fixtureRemote();
      const dir = track(makeTempDir());
      const clone = join(dir, "primary");
      git(dir, ["clone", "-q", remote, clone]);
      const linked = join(dir, "linked");
      git(clone, ["worktree", "add", "-q", "-b", "side", linked]);

      const result = runCli(linked, ["setup"]);

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /worktree/);
    });

    it("refuses a target that exists, is not empty, and is not a git clone", () => {
      const remote = fixtureRemote();
      const dir = track(makeTempDir());
      const target = join(dir, "occupied");
      writeText(join(target, "notes.txt"), "keep me\n");

      const result = runCli(dir, ["setup", remote, "occupied"]);

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /isn't a git clone/);
      assert.equal(readText(join(target, "notes.txt")), "keep me\n");
      assert.equal(existsSync(join(target, "weka.json")), false);
    });

    // The target differs from the missing path: when they are the same, git clone
    // creates an empty repository and succeeds (see the report on this test file).
    it("exits non-zero when the URL can't be cloned", () => {
      const dir = track(makeTempDir());
      const missing = join(dir, "no-such-repo");

      const result = runCli(dir, ["setup", missing, "elsewhere"]);

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /couldn't clone/);
      assert.equal(existsSync(join(dir, "elsewhere")), false);
      assert.equal(existsSync(join(dir, "elsewhere.worktrees")), false);
    });
  });

  describe("minimum version", () => {
    it("refuses a clone whose weka.json needs a newer weka, after cloning it", () => {
      const remote = fixtureRemote("99.0.0");
      const name = basename(remote);
      const dir = track(makeTempDir());

      const result = runCli(dir, ["setup", remote]);

      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /99\.0\.0/);
      assert.ok(result.stderr.includes(UPGRADE_COMMAND), result.stderr);
      assert.ok(existsSync(join(dir, name, "weka.json")));
      assert.equal(existsSync(join(dir, `${name}.worktrees`)), false);
      assert.equal(existsSync(join(dir, name, ".weka", "schema.json")), false);
    });
  });

  describe("worktreesFolder", () => {
    it("creates the worktrees folder that weka.json names instead of the default", () => {
      const remote = fixtureRemote();
      const name = basename(remote);
      const file = join(remote, "weka.json");
      const original = readText(file);
      writeText(
        file,
        applyEdits(
          original,
          modify(original, ["worktreesFolder"], "../elsewhere-trees", {}),
        ),
      );
      git(remote, ["commit", "-q", "-am", "Set worktreesFolder"]);
      const config = objectOrEmpty(
        parse(readText(file), [], { allowTrailingComma: true }),
      );
      assert.equal(config["worktreesFolder"], "../elsewhere-trees");
      const dir = track(makeTempDir());

      const result = runCli(dir, ["setup", remote]);

      assert.equal(result.status, 0, result.stderr);
      assert.ok(existsSync(join(dir, "elsewhere-trees")));
      assert.equal(existsSync(join(dir, `${name}.worktrees`)), false);
    });
  });
});
