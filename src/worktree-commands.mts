import { existsSync } from "node:fs";
import { basename } from "node:path";

import { otherClaimant, readClaims } from "./claims.mts";
import { repoContainers, type Container } from "./container.mts";
import { up } from "./container-commands.mts";
import { loadConfig } from "./config.mts";
import { LABEL_WORKTREE } from "./devcontainer-config.mts";
import { fetchPrune, listWorktrees } from "./git.mts";
import { confirmFromStdin } from "./confirm.mts";
import { canonicalPath } from "./paths.mts";
import { heldPorts, releasePorts } from "./ports.mts";
import { recordedName } from "./recorded-name.mts";
import { containing, locate, primaryNamed, type Repo } from "./repo.mts";
import {
  describeResources,
  hasMore,
  losesData,
  lookUp,
  removeImages,
  tearDown,
  type Resources,
} from "./teardown.mts";
import {
  createWorktree,
  decideRemoval,
  entryState,
  isInside,
  listEntries,
  pruneCandidates,
  removalBlocker,
  removeEntry,
  resolveEntry,
  slugClashes,
  type Entry,
  type PruneCandidate,
} from "./worktrees.mts";

import type { Context, Parsed, RunResult } from "./commands.mts";

function fail(stderr: string): RunResult {
  return { exitCode: 1, stdout: "", stderr: `${stderr}\n` };
}

function ok(stdout: string, stderr = ""): RunResult {
  return { exitCode: 0, stdout, stderr };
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

/** What to run next in a new worktree, by a name that no shell needs quoted. */
function nextCommands(entry: Pick<Entry, "label" | "slug">): string {
  const name = /^[\w.][\w./+-]*$/.test(entry.label) ? entry.label : entry.slug;
  const rows = [
    [`weka shell ${name}`, "Open a shell in the dev container"],
    [`weka exec ${name} -- <command>`, "Run a command in it"],
    [`weka code ${name}`, "Open it in VS Code"],
    [`weka down ${name}`, "Stop it"],
    [`weka rm ${name}`, "Remove the worktree and its dev container"],
  ];
  return `\nNext:\n${table(rows.map(([command, about]) => [`  ${command}`, about ?? ""]))}`;
}

export async function newWorktree(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  const input = parsed.positionals[0];
  if (input === undefined) return fail("weka new needs a branch or name");
  const from = parsed.values?.["--from"];
  try {
    const repo = locate(context);
    if (typeof repo === "string") return fail(repo);

    const created = createWorktree(
      repo.primary,
      repo.worktreesDir,
      input,
      repo.base,
      from,
      parsed.values?.["--name"],
    );
    if (!created.ok) return fail(`weka new: ${created.error}`);

    const { entry, how } = created;
    recordedName(entry);
    const branch = entry.branch ?? input;
    const origin =
      how === "existing-local"
        ? "checked out the existing local branch"
        : how === "existing-remote"
          ? `tracked the existing remote branch origin/${branch}`
          : `created from ${from ?? repo.base}`;
    const stdout = `Created worktree ${entry.path}\n  Branch ${branch}: ${origin}.\n`;
    let warnings = "";
    try {
      const started = await up(
        { positionals: [entry.name], flags: [], rest: [] },
        context,
        (text) => {
          warnings += `warning: ${text}\n`;
        },
      );
      return ok(`${stdout}${started}${nextCommands(entry)}`, warnings);
    } catch (error) {
      return {
        exitCode: 1,
        stdout,
        stderr:
          `${warnings}weka new: ${errorMessage(error)}\n` +
          `The worktree was kept. Fix the problem, then run 'weka up ${entry.label}'.\n`,
      };
    }
  } catch (error) {
    return fail(`weka new: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type ContainerState = "running" | "stopped" | "none" | "unknown";

export interface PortRow {
  name: string;
  host: number;
  /** The port in the container, or undefined when weka.json doesn't say. */
  container: number | undefined;
}

export interface WorktreeRow {
  current: boolean;
  name: string;
  branch: string;
  path: string;
  container: ContainerState;
  ports: PortRow[];
}

/** The table that `weka ls` prints: a header, then one line per row. */
export function renderWorktrees(rows: readonly WorktreeRow[]): string {
  return table([
    ["", "NAME", "BRANCH", "PATH", "CONTAINER", "PORTS"],
    ...rows.map((row) => [
      row.current ? "*" : "",
      row.name,
      row.branch,
      row.path,
      row.container,
      row.ports
        .map((p) => `${p.name}: ${p.host} -> ${p.container ?? "?"}`)
        .join(", "),
    ]),
  ]);
}

/** How long `weka ls` waits for each Docker command. */
const LS_TIMEOUT_MS = 10_000;

/** The ports in a worktree's own weka.json. Empty when it can't be loaded. */
function configuredPorts(
  path: string,
  version: string,
): Readonly<Record<string, number>> {
  // Without the folder, loadConfig would look in the folders above it.
  if (!existsSync(path)) return {};
  try {
    const loaded = loadConfig(path, version);
    return loaded.status === "ok" ? (loaded.config.ports ?? {}) : {};
  } catch {
    return {};
  }
}

export function lsWorktrees(_parsed: Parsed, context: Context): RunResult {
  try {
    const repo = locate(context);
    if (typeof repo === "string") return fail(repo);

    const infos = listWorktrees(repo.primary);
    if (infos.length === 0) return fail("weka ls: git worktree list failed");
    const current = containing(repo.cwd, infos);
    const repoPath = canonicalPath(repo.primary);
    const entries = listEntries(repo.primary);
    const labels = new Map(entries.map((entry) => [entry.path, entry.label]));
    const claims = readClaims(repo.primary);

    let stderr = "";
    let containers: Container[] | undefined = [];
    // The primary clone never has a container, so alone it needs no Docker.
    if (entries.length > 0) {
      try {
        containers = repoContainers(repoPath, repo.primary, LS_TIMEOUT_MS);
      } catch (error) {
        containers = undefined;
        stderr += `warning: couldn't read container state: ${errorMessage(error)}\n`;
      }
    }
    const stateOf = (slug: string): ContainerState => {
      if (containers === undefined) return "unknown";
      const own = containers.filter((c) => c.labels[LABEL_WORKTREE] === slug);
      if (own.length === 0) return "none";
      return own.some((c) => c.running) ? "running" : "stopped";
    };

    let portsError: string | undefined;
    const portsOf = (slug: string, path: string): PortRow[] => {
      let held: [string, number][];
      try {
        held = Object.entries(heldPorts({ repo: repoPath, worktree: slug }));
      } catch (error) {
        portsError = errorMessage(error);
        return [];
      }
      if (held.length === 0) return [];
      const configured = configuredPorts(path, context.version);
      return held.map(([name, host]) => ({
        name,
        host,
        container: Object.hasOwn(configured, name)
          ? configured[name]
          : undefined,
      }));
    };

    const rows = infos.map((info, index): WorktreeRow => {
      const slug = basename(info.path);
      const primary = index === 0;
      // weka can't tell which of them a container or port belongs to.
      const shared =
        !primary &&
        (slugClashes({ slug, path: info.path }, entries).length > 0 ||
          otherClaimant(claims, info.path, slug) !== undefined);
      return {
        current: info === current,
        name: primary ? "(primary)" : (labels.get(info.path) ?? slug),
        branch: info.branch ?? "(detached)",
        path: info.path,
        container: primary ? "none" : shared ? "unknown" : stateOf(slug),
        ports: primary || shared ? [] : portsOf(slug, info.path),
      };
    });
    if (portsError !== undefined) {
      stderr += `warning: couldn't read the reserved ports: ${portsError}\n`;
    }
    return ok(renderWorktrees(rows), stderr);
  } catch (error) {
    return fail(`weka ls: ${errorMessage(error)}`);
  }
}

/** Frees the ports of a removed worktree. Returns a warning line when that fails, else nothing. */
async function release(
  repo: string,
  entry: Entry,
  names: readonly string[],
): Promise<string> {
  try {
    for (const worktree of names) {
      // One at a time: each release takes the registry's lock.
      // oxlint-disable-next-line no-await-in-loop
      await releasePorts({ repo, worktree });
    }
    return "";
  } catch (error) {
    return `warning: couldn't release the ports of ${entry.label}: ${errorMessage(error)}\n`;
  }
}

/** What removing a worktree does in Docker, decided before anything is removed. */
interface Plan {
  resources: Resources | undefined;
  /** The names whose ports are released. */
  names: string[];
  /** What the user should know: something is left behind. */
  warnings: string[];
  /** Why the worktree can't be removed. */
  problem?: string;
}

/** The options that `weka rm` and `weka prune` share. */
interface RemovalOptions {
  force: boolean;
  keepImages: boolean;
  deleteBranch: boolean;
}

function removalOptions(parsed: Parsed, deleteBranch: boolean): RemovalOptions {
  return {
    force: parsed.flags.includes("--force"),
    keepImages: parsed.flags.includes("--keep-images"),
    deleteBranch,
  };
}

/** `plan` without the images, when `options` keeps them. */
function keepingImages(plan: Plan, { keepImages }: RemovalOptions): Plan {
  return keepImages && plan.resources !== undefined
    ? { ...plan, resources: { ...plan.resources, images: [] } }
    : plan;
}

function planRemoval(
  primary: string,
  entry: Entry,
  options: RemovalOptions,
): Plan {
  const { force } = options;
  const nothing = { resources: undefined, names: [], warnings: [] };
  const blocker = removalBlocker(primary, entry, { force });
  if (blocker !== undefined) return { ...nothing, problem: blocker };
  const found = lookUp(primary, entry);
  const { names } = found;
  switch (found.status) {
    case "found":
      return keepingImages(
        { resources: found.resources, names, warnings: [] },
        options,
      );
    case "shared":
      return {
        ...nothing,
        warnings: [
          `keeping the dev container and volumes of ${entry.label}, because ${found.path} uses the same name for its own`,
        ],
      };
    case "unclaimed":
      return force
        ? {
            ...nothing,
            names,
            warnings: [
              `keeping the dev container and volumes called ${entry.slug}, because weka can't tell whether they belong to ${entry.label}`,
            ],
          }
        : {
            ...nothing,
            problem: `Docker has a dev container or volumes called ${entry.slug}, but weka can't tell whether they belong to this worktree.\nIf they do, run 'weka up ${entry.label}' and try again. Or pass --force to remove the worktree and leave them behind.`,
          };
    case "failed":
      break;
  }
  return force
    ? {
        ...nothing,
        names,
        warnings: [
          `couldn't check the dev container of ${entry.label}, so it, its networks and its volumes may be left behind: ${found.reason}`,
        ],
      }
    : {
        ...nothing,
        problem: `its dev container couldn't be checked: ${found.reason}\nPass --force to remove the worktree and leave the container behind.`,
      };
}

/**
 * Makes the plan again just before it runs, with a `problem` when the worktree
 * can no longer be removed, or when Docker has something for it that `before`
 * hadn't. Asking and removing other worktrees take time, and git would refuse
 * only after the container and its data are gone.
 */
function planAgain(
  repo: Repo,
  entry: Entry,
  options: RemovalOptions,
  before: Plan,
): Plan {
  const { allowed, reasons } = decideRemoval(
    entryState(repo.primary, entry, repo.base),
    options,
  );
  if (!allowed) {
    return { ...before, problem: `it now has ${reasons.join(", ")}` };
  }
  const now = planRemoval(repo.primary, entry, options);
  if (now.problem === undefined && hasMore(now.resources, before.resources)) {
    return {
      ...now,
      problem: "its dev container changed in the meantime, so try again",
    };
  }
  return now;
}

/** Each thing in `resources` on a line of its own, indented by `indent`. */
function resourceLines(
  resources: Resources | undefined,
  indent: string,
  removed = false,
): string {
  if (resources === undefined) return "";
  return describeResources(resources, { state: !removed })
    .map((line) => `${indent}${line}\n`)
    .join("");
}

const DATA_LOSS = "The data in these volumes can't be recovered.\n";

function warningLines(warnings: readonly string[]): string {
  return warnings.map((text) => `warning: ${text}\n`).join("");
}

/**
 * Removes what `plan` found in Docker. A failure is returned as `error`, or
 * with `force` as a warning, and then removing the worktree can go on.
 */
function runPlan(
  plan: Plan,
  entry: Entry,
  primary: string,
  force: boolean,
): { error?: string; warning: string; removed: Resources | undefined } {
  const { resources } = plan;
  if (resources === undefined) return { warning: "", removed: undefined };
  try {
    tearDown(resources, primary);
    const images = removeImages(resources.images, primary);
    return {
      warning: warningLines(
        images.left.map(
          ({ image, reason }) =>
            `couldn't remove the image ${image}: ${reason}`,
        ),
      ),
      removed: { ...resources, images: images.removed },
    };
  } catch (error) {
    const reason = errorMessage(error);
    if (!force) {
      return {
        error: `couldn't remove its dev container: ${reason}`,
        warning: "",
        removed: undefined,
      };
    }
    return {
      warning: `warning: couldn't remove everything that Docker holds for ${entry.label}, so some of it may be left behind: ${reason}\n`,
      removed: undefined,
    };
  }
}

const KEPT =
  "The worktree was kept. Fix the problem and try again, or pass --force to remove the worktree and leave the rest behind.";

/** A worktree to remove. `reason` is why `weka prune` picked it. */
interface Removable {
  entry: Entry;
  plan: Plan;
  reason?: PruneCandidate["reason"];
}

/** Lists worktrees with everything that Docker holds for them. */
function plannedLines(removable: readonly Removable[]): string {
  const lines = removable.map(
    ({ entry, reason, plan }) =>
      `  ${entry.label}${reason === undefined ? "" : ` (${reason})`}: ${entry.path}\n${resourceLines(plan.resources, "    ")}`,
  );
  const dataLoss = removable.some(
    ({ plan }) => plan.resources !== undefined && losesData(plan.resources),
  );
  return `${lines.join("")}${dataLoss ? DATA_LOSS : ""}`;
}

/** Joins things as in `a, b and c`. */
function listed(things: readonly string[]): string {
  const last = things.at(-1) ?? "";
  return things.length < 2
    ? last
    : `${things.slice(0, -1).join(", ")} and ${last}`;
}

/** What the questions call the things to remove. Undefined when there are none. */
function removalWords(removable: readonly Removable[]): {
  worktrees: string;
  branches: string | undefined;
  images: string | undefined;
} {
  const single = removable.length === 1;
  const images = removable.flatMap(({ plan }) => plan.resources?.images ?? []);
  const hasBranch = removable.some(({ entry }) => entry.branch !== undefined);
  const branches = single ? "its branch" : "their branches";
  const owner = single ? "its" : "their";
  return {
    worktrees: single ? "the worktree" : `${removable.length} worktrees`,
    branches: hasBranch ? branches : undefined,
    images:
      images.length === 0
        ? undefined
        : `${owner} image${images.length === 1 ? "" : "s"}`,
  };
}

/**
 * Lists the worktrees, then asks once for all of them whether to remove them,
 * and after a yes, whether to remove their branches and images too. Returns the
 * options with the answers, or undefined when the worktrees must stay. The
 * branches and images are asked about only when someone can answer. Otherwise
 * the first question names those that go.
 */
function askToRemove(
  context: Context,
  options: RemovalOptions,
  removable: readonly Removable[],
  extra: { before: string; after: string; branchDecided: boolean },
): RemovalOptions | undefined {
  const ask = context.confirm ?? confirmFromStdin;
  const words = removalWords(removable);
  const interactive = context.interactive === true;
  const askBranches =
    interactive && words.branches !== undefined && !extra.branchDecided;
  const askImages = interactive && words.images !== undefined;

  const things = [
    words.worktrees,
    options.deleteBranch && !askBranches ? words.branches : undefined,
    askImages ? undefined : words.images,
  ].filter((thing) => thing !== undefined);
  const list = `${extra.before}Worktree${removable.length === 1 ? "" : "s"} to remove:\n${plannedLines(removable)}${extra.after}`;
  if (!ask(`${list}Remove ${listed(things)}?`)) return undefined;

  return {
    ...options,
    deleteBranch: askBranches
      ? ask(`Remove ${words.branches}?`, options.deleteBranch)
      : options.deleteBranch,
    keepImages: askImages
      ? !ask(`Remove ${words.images}?`, true)
      : options.keepImages,
  };
}

export async function removeWorktreeCommand(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  let options = removalOptions(
    parsed,
    parsed.flags.includes("--delete-branch"),
  );
  const { force } = options;
  const yes = parsed.flags.includes("--yes");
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
        `weka rm: you're inside ${entry.label} (${entry.path}). cd out of it first, then run weka rm again.`,
      );
    }

    const decision = decideRemoval(entryState(repo.primary, entry, repo.base), {
      force,
    });
    if (!decision.allowed) {
      const reasons = decision.reasons.map((reason) => `  - ${reason}`);
      return fail(
        [
          `weka rm: ${entry.label} has ${decision.reasons.join(", ")}.`,
          ...reasons,
          "Pass --force to remove it anyway.",
        ].join("\n"),
      );
    }

    let plan = planRemoval(repo.primary, entry, options);
    if (plan.problem !== undefined) {
      return fail(`weka rm: can't remove ${entry.label}: ${plan.problem}`);
    }

    if (!yes) {
      const answers = askToRemove(context, options, [{ entry, plan }], {
        before: warningLines(plan.warnings),
        after: "",
        branchDecided: options.deleteBranch,
      });
      if (answers === undefined) return fail("Aborted");
      options = answers;
      plan = keepingImages(plan, options);
    }

    const latest = planAgain(repo, entry, options, plan);
    if (latest.problem !== undefined) {
      return fail(`weka rm: can't remove ${entry.label}: ${latest.problem}`);
    }

    const repoPath = canonicalPath(repo.primary);
    const docker = runPlan(latest, entry, repo.primary, force);
    if (docker.error !== undefined) {
      return fail(`weka rm: ${entry.label}: ${docker.error}\n${KEPT}`);
    }
    // The question already showed the plan's warnings.
    let warning = (yes ? warningLines(plan.warnings) : "") + docker.warning;
    const gone = resourceLines(docker.removed, "  ", true);
    const removed = removeEntry(repo.primary, entry, options);
    if (removed.worktreeRemoved) {
      warning += await release(repoPath, entry, latest.names);
    }
    if (!removed.ok && !removed.worktreeRemoved) {
      const already =
        gone === "" ? "" : `\nThese were already removed:\n${gone.trimEnd()}`;
      return fail(
        `${warning}weka rm: ${removed.error ?? "couldn't remove the worktree"}${already}`,
      );
    }
    if (!removed.ok) {
      return fail(
        `${warning}Removed worktree ${entry.path}, but ${removed.error ?? "something was left undone"}`,
      );
    }
    let stdout = `Removed worktree ${entry.path}\n${gone}`;
    if (entry.branch !== undefined) {
      stdout += options.deleteBranch
        ? `Deleted branch ${entry.branch}\n`
        : `Kept branch ${entry.branch}\n`;
    }
    return ok(stdout, warning);
  } catch (error) {
    return fail(`weka rm: ${errorMessage(error)}`);
  }
}

/** The line that says a pruned worktree's branch is still there, if it is. */
function keptBranch(entry: Entry, { deleteBranch }: RemovalOptions): string {
  return deleteBranch || entry.branch === undefined
    ? ""
    : `  Kept branch ${entry.branch}\n`;
}

export async function pruneWorktrees(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  const all = parsed.flags.includes("--all");
  const atDefault = parsed.flags.includes("--at-default");
  const dryRun = parsed.flags.includes("--dry-run");
  const yes = parsed.flags.includes("--yes");
  let options = removalOptions(parsed, true);
  const { force } = options;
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

    let removable: Removable[] = [];
    const blocked: { entry: Entry; problem: string }[] = [];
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
      if (!decision.allowed) {
        skipped.push({ entry: candidate.entry, reasons: decision.reasons });
        continue;
      }
      const plan = planRemoval(repo.primary, candidate.entry, options);
      if (plan.problem === undefined) removable.push({ ...candidate, plan });
      else blocked.push({ entry: candidate.entry, problem: plan.problem });
    }
    const planWarnings = warningLines(
      removable.flatMap((c) => c.plan.warnings),
    );
    const blockedLines = blocked
      .map(
        ({ entry, problem }) =>
          `weka prune: can't remove ${entry.label}: ${problem}\n`,
      )
      .join("");

    const skippedLines = skipped.map(
      ({ entry, reasons }) =>
        `  ${entry.label} (${entry.path}): ${reasons.join(", ")}`,
    );
    let skippedNote =
      skipped.length === 0
        ? ""
        : `Skipped:\n${skippedLines.join("\n")}\nPass --force to remove skipped worktrees anyway.\n`;

    if (dryRun) {
      const wouldRemove =
        removable.length === 0
          ? "Nothing to prune.\n"
          : `Would remove:\n${plannedLines(removable)}`;
      return ok(
        `${wouldRemove}${skippedNote}`,
        `${stderr}${planWarnings}${blockedLines}`,
      );
    }

    if (removable.length === 0) {
      return {
        exitCode: blocked.length > 0 ? 1 : 0,
        stdout: `${blocked.length > 0 ? "" : "Nothing to prune.\n"}${skippedNote}`,
        stderr: `${stderr}${blockedLines}`,
      };
    }

    if (yes) {
      stderr += `${blockedLines}${planWarnings}`;
    } else {
      const answers = askToRemove(context, options, removable, {
        before: `${planWarnings}${blockedLines}`,
        after: skippedNote,
        branchDecided: false,
      });
      if (answers === undefined) {
        return { exitCode: 1, stdout: "", stderr: `${stderr}Aborted\n` };
      }
      options = answers;
      removable = removable.map((c) => ({
        ...c,
        plan: keepingImages(c.plan, answers),
      }));
      // The list above the questions had them.
      skippedNote = "";
    }

    let stdout = "";
    let pruned = 0;
    let failures = blocked.length;
    const repoPath = canonicalPath(repo.primary);
    for (const { entry, reason, plan } of removable) {
      const latest = planAgain(repo, entry, options, plan);
      if (latest.problem !== undefined) {
        failures++;
        stderr += `weka prune: can't remove ${entry.label}: ${latest.problem}\n`;
        continue;
      }
      const docker = runPlan(latest, entry, repo.primary, force);
      stderr += docker.warning;
      if (docker.error !== undefined) {
        failures++;
        stderr += `weka prune: ${entry.label}: ${docker.error}\n${KEPT}\n`;
        continue;
      }
      const gone = resourceLines(docker.removed, "  ", true);
      const removed = removeEntry(repo.primary, entry, options);
      if (removed.worktreeRemoved) {
        pruned++;
        // One at a time: each release takes the registry's lock.
        // oxlint-disable-next-line no-await-in-loop
        stderr += await release(repoPath, entry, latest.names);
      }
      if (removed.ok) {
        stdout += `Removed ${entry.label} (${reason}): ${entry.path}\n${gone}${keptBranch(entry, options)}`;
      } else {
        failures++;
        const error = removed.error ?? "unknown error";
        stderr += removed.worktreeRemoved
          ? `weka prune: Removed worktree ${entry.path}, but ${error}\n`
          : `weka prune: couldn't remove ${entry.label}: ${error}\n${gone === "" ? "" : `These were already removed:\n${gone}`}`;
      }
    }
    stdout += `Pruned ${pruned} of ${removable.length + blocked.length} worktrees.\n${skippedNote}`;
    return { exitCode: failures > 0 ? 1 : 0, stdout, stderr };
  } catch (error) {
    return fail(`weka prune: ${errorMessage(error)}`);
  }
}
