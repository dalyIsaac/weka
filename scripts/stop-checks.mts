// A Claude Code Stop hook (see .claude/settings.json). Before Claude finishes,
// it runs the type check, the linter and the quick tests, and sends Claude back
// to fix them if any fail: errors go to stderr and the exit code is 2.
//
// It stays out of the way:
// - It does nothing when no code has changed since HEAD, or since the last
//   time the checks passed.
// - It blocks at most MAX_BLOCKS times in a row; after that Claude may finish
//   and the count starts again.
// - The whole run is kept under BUDGET_MS. The slow tests (the real-git update
//   test and the end-to-end tests) are left to `npm test`.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
const SLOW_TESTS = new Set(["update.test.mts"]);

interface State {
  blocks: number;
  passedFingerprint?: string;
}

interface Step {
  name: string;
  command: string;
  args: string[];
}

function git(args: string[]): string {
  const result = spawnSync("git", args, { encoding: "utf8" });
  return result.status === 0 ? result.stdout : "";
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
      return {
        blocks: typeof blocks === "number" ? blocks : 0,
        passedFingerprint: typeof passed === "string" ? passed : undefined,
      };
    }
  } catch {
    // First run.
  }
  return { blocks: 0 };
}

function quickTestFiles(): string[] {
  return readdirSync("test")
    .filter((name) => name.endsWith(".test.mts") && !SLOW_TESTS.has(name))
    .filter((name) => statSync(join("test", name)).isFile())
    .map((name) => `test/${name}`);
}

function tail(text: string): string {
  const lines = text.trimEnd().split("\n");
  return lines.slice(-TAIL_LINES).join("\n");
}

const sessionId = readSessionId();
const stateFile = join(tmpdir(), `weka-stop-checks-${sessionId}.json`);
const state = readState(stateFile);
const save = (next: State): void =>
  writeFileSync(stateFile, JSON.stringify(next));

if (!existsSync("package.json")) process.exit(0);

const current = fingerprint();
if (current === undefined || current === state.passedFingerprint) {
  save({ ...state, blocks: 0 });
  process.exit(0);
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const steps: Step[] = [
  { name: "typecheck", command: npm, args: ["run", "typecheck"] },
  { name: "lint", command: npm, args: ["run", "lint"] },
  {
    name: "quick tests",
    command: process.execPath,
    args: ["--test", ...quickTestFiles()],
  },
];

const started = Date.now();
const failures: string[] = [];
for (const step of steps) {
  const remaining = BUDGET_MS - (Date.now() - started);
  if (remaining <= 0) {
    failures.push(
      `${step.name}: not run, the ${BUDGET_MS / 1000}s budget ran out`,
    );
    continue;
  }
  const result = spawnSync(step.command, step.args, {
    encoding: "utf8",
    timeout: remaining,
    shell: step.command === "npm.cmd",
  });
  if (result.error !== undefined) {
    failures.push(`${step.name}: ${result.error.message}`);
  } else if (result.status !== 0) {
    failures.push(
      `${step.name} failed:\n${tail(`${result.stdout}\n${result.stderr}`)}`,
    );
  }
}

if (failures.length === 0) {
  save({ blocks: 0, passedFingerprint: current });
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
process.stderr.write(
  `Checks failed (attempt ${state.blocks + 1} of ${MAX_BLOCKS}). Fix these before finishing:\n\n${failures.join("\n\n")}\n`,
);
process.exit(2);
