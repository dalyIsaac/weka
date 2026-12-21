// A Claude Code Stop hook (see .claude/settings.json). Before Claude finishes,
// it runs the type check, the linter and the quick tests, and sends Claude back
// to fix them if any fail: errors go to stderr and the exit code is 2.
//
// It stays out of the way:
// - It does nothing when no code has changed since HEAD, or since the last
//   time the checks passed. A clean tree is only skipped when HEAD is the commit
//   that last passed.
// - It blocks at most MAX_BLOCKS times in a row; after that Claude may finish
//   and the count starts again.
// - The whole run is kept under BUDGET_MS. The slow tests (the real-git update
//   test and the end-to-end tests) are left to `npm test`. A step cut short by
//   the budget is reported as a warning, not as a failure.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Claude Code runs hooks from the session's current folder, which may be a
// subfolder. Every relative path below is relative to the project root.
try {
  process.chdir(process.env.CLAUDE_PROJECT_DIR || process.cwd());
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `stop-checks: can't open the project folder, so the checks didn't run: ${reason}\n`,
  );
  process.exit(0);
}

const MAX_BLOCKS = 3;
const BUDGET_MS = 50_000;
const TAIL_LINES = 60;
/** Paths whose changes count as code. */
const CODE_PATHS = [
  "src",
  "test",
  "scripts",
  "schemas",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.build.json",
  "schema.json",
];
/** Too slow for a Stop hook; `npm test` runs them. */
const SLOW_TESTS = new Set(["update.test.mts", "stop-checks.test.mts"]);

interface State {
  blocks: number;
  /** Fingerprint of the code at the last passing run, or undefined when the tree was clean. */
  passedFingerprint?: string;
  /** HEAD at the last passing run. */
  passedHead?: string;
}

interface Step {
  name: string;
  command: string;
  args: string[];
  shell: boolean;
}

function git(args: string[]): string {
  const result = spawnSync("git", args, { encoding: "utf8" });
  return result.status === 0 ? result.stdout : "";
}

function headSha(): string | undefined {
  return git(["rev-parse", "HEAD"]).trim() || undefined;
}

/** A hash of the code's current state, or undefined when no code differs from HEAD. */
function fingerprint(): string | undefined {
  const status = git([
    "status",
    "--porcelain",
    "-z",
    "-uall",
    "--",
    ...CODE_PATHS,
  ]);
  if (status === "") return undefined;
  const hash = createHash("sha256");
  hash.update(status);
  hash.update(git(["diff", "HEAD", "--", ...CODE_PATHS]));
  for (const entry of status.split("\0")) {
    if (!entry.startsWith("?? ")) continue;
    try {
      hash.update(readFileSync(entry.slice(3)));
    } catch {
      // Gone since the status ran; the status text already differs.
    }
  }
  return hash.digest("hex");
}

function readSessionId(): string {
  try {
    const input: unknown = JSON.parse(readFileSync(0, "utf8"));
    if (typeof input === "object" && input !== null) {
      const id: unknown = Reflect.get(input, "session_id");
      if (typeof id === "string") return id.replaceAll(/[^\w-]/g, "_");
    }
  } catch {
    // No input, or not JSON.
  }
  return "unknown";
}

function readState(file: string): State {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof value === "object" && value !== null) {
      const blocks: unknown = Reflect.get(value, "blocks");
      const passed: unknown = Reflect.get(value, "passedFingerprint");
      const passedHead: unknown = Reflect.get(value, "passedHead");
      return {
        blocks: typeof blocks === "number" ? blocks : 0,
        passedFingerprint: typeof passed === "string" ? passed : undefined,
        passedHead: typeof passedHead === "string" ? passedHead : undefined,
      };
    }
  } catch {
    // First run.
  }
  return { blocks: 0 };
}

function quickTestFiles(): string[] {
  if (!existsSync("test")) return [];
  return readdirSync("test")
    .filter((name) => name.endsWith(".test.mts") && !SLOW_TESTS.has(name))
    .filter((name) => statSync(join("test", name)).isFile())
    .map((name) => `test/${name}`);
}

/**
 * The npm command for `args`. Runs npm's own CLI with Node, so no shell sits
 * between the hook and npm; the shell is only a fallback when that file can't be found.
 */
function npmStep(name: string, args: string[]): Step {
  const fromEnv = process.env.npm_execpath;
  const bundled = join(
    dirname(process.execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
  let cli: string | undefined;
  if (fromEnv && fromEnv.endsWith("npm-cli.js") && existsSync(fromEnv)) {
    cli = fromEnv;
  } else if (existsSync(bundled)) {
    cli = bundled;
  }
  if (cli !== undefined) {
    return {
      name,
      command: process.execPath,
      args: [cli, ...args],
      shell: false,
    };
  }
  return {
    name,
    command: `npm ${args.join(" ")}`,
    args: [],
    shell: true,
  };
}

function tail(text: string): string {
  const lines = text.trimEnd().split("\n");
  return lines.slice(-TAIL_LINES).join("\n");
}

function readLog(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

type Outcome =
  | { kind: "passed" }
  | { kind: "skipped" }
  | { kind: "failed"; detail: string };

/**
 * Runs one step with its output going to a temp file (not a pipe), so the
 * timeout ends it even when its children keep running.
 */
function runStep(step: Step, timeout: number): Outcome {
  const logPath = join(
    tmpdir(),
    `weka-stop-checks-${process.pid}-${randomUUID()}.log`,
  );
  const fd = openSync(logPath, "w");
  try {
    const result = spawnSync(step.command, step.args, {
      stdio: ["ignore", fd, fd],
      timeout,
      shell: step.shell,
      windowsHide: true,
    });
    // A step killed by the timeout was cut short by the budget, not broken.
    if (
      result.error !== undefined &&
      Reflect.get(result.error, "code") === "ETIMEDOUT"
    ) {
      return { kind: "skipped" };
    }
    if (result.error !== undefined) {
      return {
        kind: "failed",
        detail: `${step.name}: ${result.error.message}`,
      };
    }
    if (result.status !== 0) {
      return {
        kind: "failed",
        detail: `${step.name} failed:\n${tail(readLog(logPath))}`,
      };
    }
    return { kind: "passed" };
  } finally {
    closeSync(fd);
    rmSync(logPath, { force: true });
  }
}

const sessionId = readSessionId();
const stateFile = join(tmpdir(), `weka-stop-checks-${sessionId}.json`);
const state = readState(stateFile);
const save = (next: State): void =>
  writeFileSync(stateFile, JSON.stringify(next));

if (!existsSync("package.json")) process.exit(0);

const current = fingerprint();
const head = headSha();
const unchanged =
  current === undefined
    ? head !== undefined && head === state.passedHead
    : current === state.passedFingerprint;
if (unchanged) {
  save({ ...state, blocks: 0 });
  process.exit(0);
}

const steps: Step[] = [
  npmStep("typecheck", ["run", "typecheck"]),
  npmStep("lint", ["run", "lint"]),
];
const tests = quickTestFiles();
if (tests.length > 0) {
  steps.push({
    name: "quick tests",
    command: process.execPath,
    args: ["--test", ...tests],
    shell: false,
  });
}

const started = Date.now();
const failures: string[] = [];
const skipped: string[] = [];
for (const step of steps) {
  const remaining = BUDGET_MS - (Date.now() - started);
  if (remaining <= 0) {
    skipped.push(step.name);
    continue;
  }
  const outcome = runStep(step, remaining);
  if (outcome.kind === "failed") failures.push(outcome.detail);
  if (outcome.kind === "skipped") skipped.push(step.name);
}

const skippedNote =
  skipped.length > 0
    ? `Not run because the ${BUDGET_MS / 1000}s budget ran out: ${skipped.join(", ")}. Run \`npm test\` to check them.`
    : "";

if (failures.length === 0 && skipped.length > 0) {
  // Nothing failed, but the checks didn't all finish, so don't record a pass.
  save({ ...state, blocks: 0 });
  process.stderr.write(`stop-checks: warning: ${skippedNote}\n`);
  process.exit(0);
}

if (failures.length === 0) {
  save({
    blocks: 0,
    passedFingerprint: current,
    passedHead: head,
  });
  process.exit(0);
}

if (state.blocks >= MAX_BLOCKS) {
  // Give up for this turn instead of looping forever.
  save({ blocks: 0 });
  process.stderr.write(
    `stop-checks: still failing after ${MAX_BLOCKS} attempts, so not blocking again.\n`,
  );
  process.exit(0);
}

save({ blocks: state.blocks + 1 });
const notes = skippedNote === "" ? "" : `\n\n${skippedNote}`;
process.stderr.write(
  `Checks failed (attempt ${state.blocks + 1} of ${MAX_BLOCKS}). Fix these before finishing:\n\n${failures.join("\n\n")}${notes}\n`,
);
process.exit(2);
