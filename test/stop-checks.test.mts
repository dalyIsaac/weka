import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { REPO_ROOT, git, makeTempDir, removeDir } from "./e2e/helpers.mts";

// These run scripts/stop-checks.mts against a stub project whose typecheck and
// lint scripts pass, or fail when a `fail-<name>` file exists. The hook runs
// from a subfolder, to check that it changes to CLAUDE_PROJECT_DIR.
const HOOK = join(REPO_ROOT, "scripts", "stop-checks.mts");

const CHECK_SCRIPT = [
  'import { existsSync } from "node:fs";',
  "const name = process.argv[2];",
  'if (existsSync("fail-" + name)) {',
  '  process.stderr.write("stub " + name + " failure\\n");',
  "  process.exit(1);",
  "}",
].join("\n");

const created: string[] = [];
const sessions: string[] = [];

function stateFileFor(session: string): string {
  return join(tmpdir(), `weka-stop-checks-${session}.json`);
}

/** A git repository holding a stub package.json, one source file and one failing test, committed. The hook mustn't run the test. */
function makeProject(): string {
  const dir = makeTempDir("weka-stop-hook-");
  created.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "stub",
      private: true,
      scripts: {
        typecheck: "node check.mjs typecheck",
        lint: "node check.mjs lint",
      },
    }),
  );
  writeFileSync(join(dir, "check.mjs"), CHECK_SCRIPT);
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "hello.mts"), "export const hello = 1;\n");
  mkdirSync(join(dir, "test"));
  writeFileSync(
    join(dir, "test", "broken.test.mts"),
    'import { it } from "node:test";\nit("fails", () => {\n  throw new Error();\n});\n',
  );
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "weka tests"]);
  git(dir, ["config", "user.email", "weka-tests@example.invalid"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "Stub project"]);
  return dir;
}

/** A session id unique to one test, so each test has its own saved state. */
function newSession(): string {
  const session = `test-${randomUUID()}`;
  sessions.push(session);
  return session;
}

/** Runs the hook from `<project>/src` with the session's id on stdin. */
function runHook(project: string, session: string) {
  return spawnSync(process.execPath, [HOOK], {
    cwd: join(project, "src"),
    env: { ...process.env, CLAUDE_PROJECT_DIR: project },
    input: JSON.stringify({ session_id: session }),
    encoding: "utf8",
    timeout: 120_000,
  });
}

/** Changes a source file so the tree has code that differs from HEAD. */
function editSource(project: string, text: string): void {
  writeFileSync(join(project, "src", "hello.mts"), text);
}

after(() => {
  for (const dir of created) removeDir(dir);
  for (const session of sessions) {
    rmSync(stateFileFor(session), { force: true });
  }
});

describe("stop hook", () => {
  it("skips the checks when no code has changed since the last passing run", () => {
    const project = makeProject();
    const session = newSession();

    const first = runHook(project, session);
    assert.equal(first.status, 0, first.stderr);

    // The checks would now fail, but nothing has changed since they passed.
    writeFileSync(join(project, "fail-lint"), "");
    const second = runHook(project, session);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.stderr, "");
  });

  it("exits 2 with the failing check's output on stderr", () => {
    const project = makeProject();
    const session = newSession();
    editSource(project, "export const hello = 2;\n");
    writeFileSync(join(project, "fail-lint"), "");

    const result = runHook(project, session);

    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Checks failed/);
    assert.match(result.stderr, /stub lint failure/);
  });

  it("stops blocking on the fourth consecutive failure", () => {
    const project = makeProject();
    const session = newSession();
    editSource(project, "export const hello = 3;\n");
    writeFileSync(join(project, "fail-lint"), "");

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const blocked = runHook(project, session);
      assert.equal(blocked.status, 2, `attempt ${attempt}: ${blocked.stderr}`);
    }
    const fourth = runHook(project, session);

    assert.equal(fourth.status, 0, fourth.stderr);
    assert.match(fourth.stderr, /not blocking again/);
  });

  it("exits 0 when every check passes", () => {
    const project = makeProject();
    const session = newSession();
    editSource(project, "export const hello = 4;\n");

    const result = runHook(project, session);

    assert.equal(result.status, 0, result.stderr);
  });
});
