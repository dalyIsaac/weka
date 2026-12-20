import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What weka knows about the primary clone when it decides whether to update it. */
export type RepoState = {
  /** Checked-out branch, or undefined when HEAD is detached. */
  branch: string | undefined;
  defaultBranch: string;
  /** True when tracked files have uncommitted changes. */
  dirty: boolean;
  /** Commits on the local branch that origin/<defaultBranch> doesn't have. */
  ahead: number;
  /** Commits on origin/<defaultBranch> that the local branch doesn't have. */
  behind: number;
};

export type Decision =
  | { action: "up-to-date" }
  | { action: "fast-forward" }
  | {
      action: "warn";
      reason: "dirty" | "diverged" | "not-on-default-branch";
    };

/** How often weka checks for updates, unless the caller says otherwise. */
export const DEFAULT_INTERVAL_MINUTES = 1440;

const STAMP_FILE = join(".weka", "last-update-check");
const FETCH_TIMEOUT_MS = 20_000;

/** Decides what to do with a clone. Never fast-forwards when the local branch has commits of its own. */
export function decideFastForward(state: RepoState): Decision {
  if (state.behind === 0) return { action: "up-to-date" };
  if (state.ahead > 0) return { action: "warn", reason: "diverged" };
  if (state.branch !== state.defaultBranch) {
    return { action: "warn", reason: "not-on-default-branch" };
  }
  if (state.dirty) return { action: "warn", reason: "dirty" };
  return { action: "fast-forward" };
}

/**
 * True when an update check should run: it has never run, the clock went
 * back, or at least `intervalMs` has passed since the last check.
 */
export function shouldCheck(
  lastCheckMs: number | undefined,
  nowMs: number,
  intervalMs: number,
): boolean {
  if (lastCheckMs === undefined) return true;
  if (nowMs < lastCheckMs) return true;
  return nowMs - lastCheckMs >= intervalMs;
}

/** Runs git without ever prompting, so a background check can't stall a command. */
function git(
  root: string,
  args: string[],
  options: { timeout?: number; quiet?: boolean } = {},
) {
  return spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    timeout: options.timeout ?? FETCH_TIMEOUT_MS,
    // No pipes to hold open, so the timeout also applies on Windows.
    stdio: options.quiet ? "ignore" : ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    },
  });
}

function succeeded(result: ReturnType<typeof git>): boolean {
  return result.error === undefined && result.status === 0;
}

function readStamp(root: string): number | undefined {
  try {
    const value = Number(readFileSync(join(root, STAMP_FILE), "utf8").trim());
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeStamp(root: string, nowMs: number): void {
  try {
    mkdirSync(join(root, ".weka"), { recursive: true });
    writeFileSync(join(root, STAMP_FILE), `${nowMs}`);
  } catch {
    // A stamp that can't be written only means the next run checks again.
  }
}

/** The branch origin/HEAD points at, or main or master when those exist on origin. */
function findDefaultBranch(root: string): string | undefined {
  const head = git(root, [
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  if (succeeded(head)) {
    const name = head.stdout.trim().replace(/^origin\//, "");
    if (name !== "") return name;
  }
  for (const candidate of ["main", "master"]) {
    const ref = git(root, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/remotes/origin/${candidate}`,
    ]);
    if (succeeded(ref)) return candidate;
  }
  return undefined;
}

function readRepoState(
  root: string,
  defaultBranch: string,
): RepoState | undefined {
  const branchResult = git(root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const branch =
    succeeded(branchResult) && branchResult.stdout.trim() !== ""
      ? branchResult.stdout.trim()
      : undefined;

  const status = git(root, ["status", "--porcelain", "--untracked-files=no"]);
  const dirty = succeeded(status) && status.stdout.trim() !== "";

  const counts = git(root, [
    "rev-list",
    "--left-right",
    "--count",
    `HEAD...origin/${defaultBranch}`,
  ]);
  if (!succeeded(counts)) return undefined;
  const [ahead = 0, behind = 0] = counts.stdout.trim().split(/\s+/).map(Number);
  return { branch, defaultBranch, dirty, ahead, behind };
}

function warningFor(
  root: string,
  defaultBranch: string,
  reason: "dirty" | "diverged" | "not-on-default-branch",
): string {
  const base = `warning: ${root} is behind origin/${defaultBranch}`;
  const reasons = {
    dirty: `but has uncommitted changes, so weka didn't update it.`,
    diverged: `and has local commits of its own, so weka didn't update it.`,
    "not-on-default-branch": `but isn't on ${defaultBranch}, so weka didn't update it.`,
  };
  return `${base} ${reasons[reason]}`;
}

/**
 * Fetches origin and fast-forwards the primary clone when that is safe.
 * Returns warning lines for anything weka left alone. Never throws.
 */
export function checkPrimaryClone(
  root: string,
  options: { now: number; intervalMinutes: number },
): string[] {
  try {
    const remote = git(root, ["remote", "get-url", "origin"]);
    if (!succeeded(remote)) return [];

    const intervalMs = options.intervalMinutes * 60_000;
    if (!shouldCheck(readStamp(root), options.now, intervalMs)) return [];
    writeStamp(root, options.now);

    const defaultBranch = findDefaultBranch(root);
    if (defaultBranch === undefined) return [];

    const fetch = git(
      root,
      [
        "fetch",
        "--quiet",
        "origin",
        `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`,
      ],
      { quiet: true },
    );
    if (!succeeded(fetch)) return [];

    const state = readRepoState(root, defaultBranch);
    if (state === undefined) return [];
    const decision = decideFastForward(state);
    switch (decision.action) {
      case "up-to-date":
        return [];
      case "warn":
        return [warningFor(root, defaultBranch, decision.reason)];
      case "fast-forward": {
        const merge = git(
          root,
          ["merge", "--ff-only", `origin/${defaultBranch}`],
          { quiet: true },
        );
        if (succeeded(merge)) return [];
        return [
          `warning: could not fast-forward ${root} to origin/${defaultBranch}, so weka didn't update it.`,
        ];
      }
      default:
        return [];
    }
  } catch {
    return [];
  }
}
