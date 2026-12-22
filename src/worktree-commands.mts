import { realpathSync } from "node:fs";
import { basename } from "node:path";

import { CONFIG_FILE, loadConfig } from "./config.mts";
import {
  branchExists,
  defaultBranch,
  fetchPrune,
  listWorktrees,
  type WorktreeInfo,
} from "./git.mts";
import { confirmFromStdin } from "./confirm.mts";
import { canonicalPath } from "./paths.mts";
import { releasePorts } from "./ports.mts";
import { primaryCloneRoot, worktreesPath } from "./setup.mts";
import {
  createWorktree,
  decideRemoval,
  entryState,
  isInside,
  listEntries,
  pruneCandidates,
  removeEntry,
  resolveEntry,
  slugClashes,
  type Entry,
  type PruneCandidate,
} from "./worktrees.mts";

import type { Context, Parsed, RunResult } from "./commands.mts";

/** Where a weka-managed repository keeps its worktrees. */
export interface Repo {
  /** The primary clone's root. */
  primary: string;
  worktreesDir: string;
  /** The default branch: weka.json's defaultBranch, or the git-based default. */
  base: string;
  /** The folder the command runs in, resolved. */
  cwd: string;
}

function fail(stderr: string): RunResult {
  return { exitCode: 1, stdout: "", stderr: `${stderr}\n` };
}

function ok(stdout: string, stderr = ""): RunResult {
  return { exitCode: 0, stdout, stderr };
}

function resolvedCwd(cwd: string): string {
  try {
    // Only the native call expands Windows short names (PROGRA~1), which git's paths don't use.
    return realpathSync.native(cwd);
  } catch {
    return cwd;
  }
}

/** Finds the repository for `context.cwd`, or a message explaining why it can't. */
export function locate(context: Context): Repo | string {
  const loaded = loadConfig(context.cwd, context.version);
  if (loaded.status === "none") {
    return `weka: no ${CONFIG_FILE} found for this folder. Run 'weka setup' or 'weka init' in the repository first.`;
  }
  if (loaded.status !== "ok") {
    return `weka: can't load ${CONFIG_FILE}`;
  }
  const primary = primaryCloneRoot(loaded.root);
  if (primary === undefined) {
    return "weka: this folder isn't inside a git repository";
  }
  const configured = loaded.config.defaultBranch;
  if (
    configured !== undefined &&
    branchExists(primary, configured) === "none"
  ) {
    return `weka: ${CONFIG_FILE} defaultBranch "${configured}" doesn't exist in this repository`;
  }
  return {
    primary,
    worktreesDir: worktreesPath(primary, loaded.config.worktreesFolder),
    base: defaultBranch(primary, configured),
    cwd: resolvedCwd(context.cwd),
  };
}

/** The item whose folder holds `cwd`, preferring the innermost one. */
export function containing<T extends { path: string }>(
  cwd: string,
  items: readonly T[],
): T | undefined {
  let best: T | undefined;
  for (const item of items) {
    if (!isInside(cwd, item.path)) continue;
    if (best === undefined || item.path.length > best.path.length) best = item;
  }
  return best;
}

/** Pads each column to its widest cell. The last column is left as it is. */
function table(rows: readonly (readonly string[])[]): string {
  const width = rows[0]?.length ?? 0;
  const widths = Array.from({ length: width }, (_, column) =>
    Math.max(...rows.map((row) => (row[column] ?? "").length)),
  );
  return `${rows
    .map((row) =>
      row
        .map((cell, column) =>
          column === width - 1 ? cell : cell.padEnd(widths[column] ?? 0),
        )
        .join("  ")
        .trimEnd(),
    )
    .join("\n")}\n`;
}

/** The primary clone's entry, as git lists it first. */
function primaryInfo(primary: string): WorktreeInfo | undefined {
  return listWorktrees(primary)[0];
}

/** The primary clone's entry, when `input` is its branch or folder name. */
export function primaryNamed(
  primary: string,
  input: string,
): WorktreeInfo | undefined {
  const info = primaryInfo(primary);
  if (info === undefined) return undefined;
  const named = info.branch === input || basename(info.path) === input;
  return named ? info : undefined;
}

export function newWorktree(parsed: Parsed, context: Context): RunResult {
  const input = parsed.positionals[0];
  if (input === undefined) return fail("weka new needs a branch or name");
  try {
    const repo = locate(context);
    if (typeof repo === "string") return fail(repo);

    const created = createWorktree(
      repo.primary,
      repo.worktreesDir,
      input,
      repo.base,
    );
    if (!created.ok) return fail(`weka new: ${created.error}`);

    const { entry, how } = created;
    const branch = entry.branch ?? input;
    const origin =
      how === "existing-local"
        ? "checked out the existing local branch"
        : how === "existing-remote"
          ? `tracked the existing remote branch origin/${branch}`
          : `created from ${repo.base}`;
    return ok(
      `Created worktree ${entry.path}\n` +
        `  Branch ${branch}: ${origin}.\n` +
        `Dev container: not created yet. Start it with 'weka up ${branch}'.\n`,
    );
  } catch (error) {
    return fail(`weka new: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function lsWorktrees(_parsed: Parsed, context: Context): RunResult {
  try {
    const repo = locate(context);
    if (typeof repo === "string") return fail(repo);

    const infos = listWorktrees(repo.primary);
    if (infos.length === 0) return fail("weka ls: git worktree list failed");
    const current = containing(repo.cwd, infos);
    const rows: string[][] = [["", "NAME", "BRANCH", "PATH", "CONTAINER"]];
    for (const [index, info] of infos.entries()) {
      rows.push([
        info === current ? "*" : "",
        index === 0 ? "(primary)" : (info.branch ?? basename(info.path)),
        info.branch ?? "(detached)",
        info.path,
        "none",
      ]);
    }
    return ok(table(rows));
  } catch (error) {
    return fail(`weka ls: ${errorMessage(error)}`);
  }
}

/** Frees the ports of a removed worktree. Returns a warning line when that fails, else nothing. */
async function release(repo: string, entry: Entry): Promise<string> {
  // Ports are kept under the folder's name, so another worktree with it still needs them.
  if (slugClashes(entry, listEntries(repo)).length > 0) return "";
  try {
    await releasePorts({ repo, worktree: entry.slug });
    return "";
  } catch (error) {
    return `warning: couldn't release the ports of ${entry.name}: ${errorMessage(error)}\n`;
  }
}

export async function removeWorktreeCommand(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  const force = parsed.flags.includes("--force");
  const yes = parsed.flags.includes("--yes");
  const deleteBranch = parsed.flags.includes("--delete-branch");
  const input = parsed.positionals[0];
  if (input === undefined) return fail("weka rm needs a branch or name");
  try {
    const repo = locate(context);
    if (typeof repo === "string") return fail(repo);

    // A managed worktree wins, even when its name matches the primary clone's.
    const entry = resolveEntry(repo.primary, input);
    if (entry === undefined) {
      if (primaryNamed(repo.primary, input) !== undefined) {
        return fail(
          `weka rm: ${input} is the primary clone, which weka won't remove`,
        );
      }
      return fail(`weka rm: no worktree named ${input}`);
    }

    if (isInside(repo.cwd, entry.path)) {
      return fail(
        `weka rm: you're inside ${entry.name} (${entry.path}). cd out of it first, then run weka rm again.`,
      );
    }

    const decision = decideRemoval(entryState(repo.primary, entry, repo.base), {
      force,
    });
    if (!decision.allowed) {
      const reasons = decision.reasons.map((reason) => `  - ${reason}`);
      return fail(
        [
          `weka rm: ${entry.name} has ${decision.reasons.join(", ")}.`,
          ...reasons,
          "Pass --force to remove it anyway.",
        ].join("\n"),
      );
    }

    if (!yes) {
      const branch =
        deleteBranch && entry.branch !== undefined
          ? ` and delete branch ${entry.branch}`
          : "";
      const ask = context.confirm ?? confirmFromStdin;
      if (!ask(`Remove worktree ${entry.path}${branch}?`)) {
        return fail("Aborted");
      }
    }

    const repoPath = canonicalPath(repo.primary);
    const removed = removeEntry(repo.primary, entry, { force, deleteBranch });
    const warning = removed.worktreeRemoved
      ? await release(repoPath, entry)
      : "";
    if (!removed.ok && !removed.worktreeRemoved) {
      return fail(
        `weka rm: ${removed.error ?? "couldn't remove the worktree"}`,
      );
    }
    if (!removed.ok) {
      return fail(
        `${warning}Removed worktree ${entry.path}, but ${removed.error ?? "something was left undone"}`,
      );
    }
    let stdout = `Removed worktree ${entry.path}\n`;
    if (entry.branch !== undefined) {
      stdout += deleteBranch
        ? `Deleted branch ${entry.branch}\n`
        : `Kept branch ${entry.branch}\n`;
    }
    return ok(stdout, warning);
  } catch (error) {
    return fail(`weka rm: ${errorMessage(error)}`);
  }
}

export async function pruneWorktrees(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  const all = parsed.flags.includes("--all");
  const atDefault = parsed.flags.includes("--at-default");
  const dryRun = parsed.flags.includes("--dry-run");
  const yes = parsed.flags.includes("--yes");
  const force = parsed.flags.includes("--force");
  try {
    const repo = locate(context);
    if (typeof repo === "string") return fail(repo);

    let stderr = "";
    if (!dryRun) {
      const fetched = fetchPrune(repo.primary);
      if (!fetched.ok) {
        stderr += `warning: couldn't fetch from origin, so branch state may be stale: ${fetched.stderr}\n`;
      }
    }

    const removable: PruneCandidate[] = [];
    const skipped: { entry: Entry; reasons: string[] }[] = [];
    const candidates = pruneCandidates(repo.primary, {
      all,
      atDefault,
      base: repo.base,
    });
    for (const candidate of candidates) {
      if (isInside(repo.cwd, candidate.entry.path)) {
        skipped.push({
          entry: candidate.entry,
          reasons: ["it is the worktree you are in"],
        });
        continue;
      }
      const decision = decideRemoval(candidate.state, { force });
      if (decision.allowed) removable.push(candidate);
      else skipped.push({ entry: candidate.entry, reasons: decision.reasons });
    }

    const skippedLines = skipped.map(
      ({ entry, reasons }) =>
        `  ${entry.name} (${entry.path}): ${reasons.join(", ")}`,
    );
    const skippedNote =
      skipped.length === 0
        ? ""
        : `Skipped:\n${skippedLines.join("\n")}\nPass --force to remove skipped worktrees anyway.\n`;

    if (dryRun) {
      const wouldRemove =
        removable.length === 0
          ? "Nothing to prune.\n"
          : `Would remove:\n${removable
              .map((c) => `  ${c.entry.name} (${c.reason}): ${c.entry.path}`)
              .join("\n")}\n`;
      return ok(`${wouldRemove}${skippedNote}`, stderr);
    }

    if (removable.length === 0) {
      return ok(`Nothing to prune.\n${skippedNote}`, stderr);
    }

    if (!yes) {
      const ask = context.confirm ?? confirmFromStdin;
      const question = `Remove ${removable.length} worktree${removable.length === 1 ? "" : "s"} and delete their branches?`;
      if (!ask(question))
        return { exitCode: 1, stdout: "", stderr: `${stderr}Aborted\n` };
    }

    let stdout = "";
    let pruned = 0;
    let failures = 0;
    const repoPath = canonicalPath(repo.primary);
    for (const { entry, reason } of removable) {
      const removed = removeEntry(repo.primary, entry, {
        force,
        deleteBranch: true,
      });
      if (removed.worktreeRemoved) {
        pruned++;
        // One at a time: each release takes the registry's lock.
        // oxlint-disable-next-line no-await-in-loop
        stderr += await release(repoPath, entry);
      }
      if (removed.ok) {
        stdout += `Removed ${entry.name} (${reason}): ${entry.path}\n`;
      } else {
        failures++;
        const error = removed.error ?? "unknown error";
        stderr += removed.worktreeRemoved
          ? `weka prune: Removed worktree ${entry.path}, but ${error}\n`
          : `weka prune: couldn't remove ${entry.name}: ${error}\n`;
      }
    }
    stdout += `Pruned ${pruned} of ${removable.length} worktrees.\n${skippedNote}`;
    return { exitCode: failures > 0 ? 1 : 0, stdout, stderr };
  } catch (error) {
    return fail(`weka prune: ${errorMessage(error)}`);
  }
}
