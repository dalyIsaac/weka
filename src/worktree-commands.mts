import { existsSync, rmSync } from "node:fs";
import { basename } from "node:path";

import { containerStates, type ContainerState } from "./container-state.mts";
import { loadTarget, up } from "./container-commands.mts";
import { loadConfig } from "./config.mts";
import { fetchPrune, listWorktrees } from "./git.mts";
import { resolveHarnesses } from "./harnesses.mts";
import { askWhatElse, askYesNo, type Extra } from "./confirm.mts";
import { canonicalPath, cliTempFolder } from "./paths.mts";
import { heldPorts, releasePorts } from "./ports.mts";
import { recordedName } from "./recorded-name.mts";
import {
  codeWorktree,
  requireCode,
  shellAfterUp,
} from "./session-commands.mts";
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

/**
 * What to run next in a new worktree, by a name that no shell needs quoted.
 * `harnesses` are the names of those in its weka.json. `opened` says that VS
 * Code has the worktree open already, and `inShell` that a shell is about to.
 */
function nextCommands(
  entry: Pick<Entry, "label" | "slug">,
  harnesses: Iterable<string>,
  opened: boolean,
  inShell: boolean,
): string {
  const name = /^[\w.][\w./+-]*$/.test(entry.label) ? entry.label : entry.slug;
  const rows = [
    [`weka cd ${name}`, "Go to its folder"],
    ...(inShell
      ? []
      : [[`weka shell ${name}`, "Open a shell in the dev container"]]),
    [`weka exec ${name} -- <command>`, "Run a command in it"],
    ...(opened ? [] : [[`weka code ${name}`, "Open it in VS Code"]]),
    ...[...harnesses]
      .toSorted()
      .map((harness) => [`weka ${harness} ${name}`, `Run ${harness} in it`]),
    [`weka down ${name}`, "Stop it"],
    [`weka rm ${name}`, "Remove the worktree and its dev container"],
  ];
  return `\nNext:\n${table(rows.map(([command, about]) => [`  ${command}`, about ?? ""]))}`;
}

/**
 * Starts the dev container of a worktree that `weka new` made, and with `code`
 * opens it in VS Code, and with `shell` then opens a shell in it. `created` says
 * what was made, and is printed either way.
 */
async function startNew(
  entry: Entry,
  context: Context,
  created: string,
  { code, shell }: { code: boolean; shell: boolean },
): Promise<RunResult> {
  const only = { positionals: [entry.name], flags: [], rest: [] };
  let warnings = "";
  try {
    const started = await up(only, context, (text) => {
      warnings += `warning: ${text}\n`;
    });
    const { config } = loadTarget(entry, context);
    const harnesses = resolveHarnesses(config.harnesses).keys();
    // It prints its own errors, which say what failed.
    const opened = code ? await codeWorktree(only, context) : undefined;
    const exitCode = opened?.exitCode ?? 0;
    const retry =
      exitCode === 0
        ? ""
        : `The worktree and its dev container were kept. Fix the problem, then run 'weka code ${entry.label}'.\n`;
    const inShell = shell && exitCode === 0;
    const next = nextCommands(
      entry,
      harnesses,
      opened?.exitCode === 0,
      inShell,
    );
    const result = {
      exitCode,
      stdout: `${created}${started}${opened?.stdout ?? ""}${next}`,
      stderr: `${warnings}${opened?.stderr ?? ""}${retry}`,
    };
    if (!inShell) return result;
    return shellAfterUp(
      only,
      context,
      result,
      (command) => `weka ${command} ${entry.label}`,
    );
  } catch (error) {
    return {
      exitCode: 1,
      stdout: created,
      stderr:
        `${warnings}weka new: ${errorMessage(error)}\n` +
        `The worktree was kept. Fix the problem, then run 'weka ${code ? "code" : "up"} ${entry.label}'.\n`,
    };
  }
}

export async function newWorktree(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  const input = parsed.positionals[0];
  if (input === undefined) return fail("weka new needs a branch or name");
  const from = parsed.values?.["--from"];
  const code = parsed.flags.includes("--code");
  const shell = parsed.flags.includes("--shell");
  try {
    // Before anything is created, because starting a container takes a while.
    if (code) requireCode();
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
    // A name from --name is what the title shows.
    recordedName({ ...entry, name: entry.label });
    const branch = entry.branch ?? input;
    const origin =
      how === "existing-local"
        ? "checked out the existing local branch"
        : how === "existing-remote"
          ? `tracked the existing remote branch origin/${branch}`
          : `created from ${from ?? repo.base}`;
    const stdout = `Created worktree ${entry.path}\n  Branch ${branch}: ${origin}.\n`;
    return await startNew(entry, context, stdout, { code, shell });
  } catch (error) {
    return fail(`weka new: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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

    let stderr = "";
    const states = containerStates(repo.primary, entries);
    if (states.error !== undefined) {
      stderr += `warning: couldn't read container state: ${states.error}\n`;
    }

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
      const shared = states.isShared({ slug, path: info.path });
      const container = states.of({ slug, path: info.path });
      // A primary clone without a container has never reserved ports either.
      const hasPorts = !shared && !(primary && container === "none");
      return {
        current: info === current,
        name: primary ? "(primary)" : (labels.get(info.path) ?? slug),
        branch: info.branch ?? "(detached)",
        path: info.path,
        container,
        ports: hasPorts ? portsOf(slug, info.path) : [],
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

/** Removes the dev container CLI's temporary folder. Returns a warning line when that fails, else nothing. */
function removeCliTemp(folder: string): string {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    return "";
  } catch (error) {
    return `warning: couldn't remove the temporary folder ${folder}: ${errorMessage(error)}\n`;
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
  reason: PruneCandidate["reason"] | undefined,
): Plan {
  const state = entryState(repo.primary, entry, repo.base);
  const { allowed, reasons } = decideRemoval(state, options);
  if (!allowed) {
    return { ...before, problem: `it now has ${reasons.join(", ")}` };
  }
  // prune listed it without such work, which --force mustn't remove.
  if (reason !== undefined && reason !== "all" && state.unpublishedWork) {
    return { ...before, problem: "it now has work that was never pushed" };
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
async function askToRemove(
  context: Context,
  options: RemovalOptions,
  removable: readonly Removable[],
  given: { before: string; after: string; branchDecided: boolean },
): Promise<RemovalOptions | undefined> {
  const words = removalWords(removable);
  const interactive = context.interactive === true;
  const extras: Extra<"branches" | "images">[] = [];
  if (interactive && words.branches !== undefined && !given.branchDecided) {
    extras.push({
      value: "branches",
      what: words.branches,
      checked: options.deleteBranch,
    });
  }
  if (interactive && words.images !== undefined) {
    extras.push({ value: "images", what: words.images, checked: true });
  }
  const isAsked = (value: "branches" | "images"): boolean =>
    extras.some((extra) => extra.value === value);

  const things = [
    words.worktrees,
    options.deleteBranch && !isAsked("branches") ? words.branches : undefined,
    isAsked("images") ? undefined : words.images,
  ].filter((thing) => thing !== undefined);
  const list = `${given.before}Worktree${removable.length === 1 ? "" : "s"} to remove:\n${plannedLines(removable)}${given.after}`;
  if (!(await askYesNo(context, list, `Remove ${listed(things)}?`))) {
    return undefined;
  }
  const chosen = await askWhatElse(context, extras);
  if (chosen === undefined) return undefined;

  return {
    ...options,
    deleteBranch: isAsked("branches")
      ? chosen.includes("branches")
      : options.deleteBranch,
    keepImages: isAsked("images")
      ? !chosen.includes("images")
      : options.keepImages,
  };
}

/** What became of a worktree that `removeOne` was asked to remove. */
type Removal =
  /** It can no longer be removed, so nothing was changed. */
  | { status: "refused"; problem: string }
  /** Docker failed, so the worktree was kept. */
  | { status: "failed"; error: string }
  /** git kept the worktree. `gone` lists what Docker had already removed. */
  | { status: "kept"; error: string; gone: string; warning: string }
  /** The worktree is gone, but something after it failed. */
  | { status: "partly"; error: string; warning: string }
  | { status: "removed"; gone: string; warning: string };

/**
 * Removes a worktree and what Docker holds for it. Its containers and volumes
 * go first, so everything that could stop the removal is checked before them.
 */
async function removeOne(
  repo: Repo,
  { entry, plan, reason }: Removable,
  options: RemovalOptions,
): Promise<Removal> {
  const latest = planAgain(repo, entry, options, plan, reason);
  if (latest.problem !== undefined) {
    return { status: "refused", problem: latest.problem };
  }
  const repoPath = canonicalPath(repo.primary);
  const docker = runPlan(latest, entry, repo.primary, options.force);
  if (docker.error !== undefined) {
    return { status: "failed", error: docker.error };
  }
  const gone = resourceLines(docker.removed, "  ", true);
  // Before the worktree, because the folder's name comes from its real path, and
  // git can forget a worktree that it couldn't delete, which ends in "kept". A
  // container that is left behind may still need its Compose files.
  const cleaned =
    docker.warning +
    (docker.removed === undefined
      ? ""
      : removeCliTemp(cliTempFolder(entry.path)));
  const removed = removeEntry(repo.primary, entry, options);
  const error = removed.error ?? "unknown error";
  if (!removed.worktreeRemoved) {
    return { status: "kept", error, gone, warning: cleaned };
  }
  const warning = cleaned + (await release(repoPath, entry, latest.names));
  return removed.ok
    ? { status: "removed", gone, warning }
    : { status: "partly", error, warning };
}

/** The worktree that `weka rm` was asked to remove, or why it can't be. */
function entryToRemove(
  repo: Repo,
  input: string,
  chosen: Entry | undefined,
): Entry | string {
  // A managed worktree wins, even when its name matches the primary clone's.
  const entry = resolveEntry(repo.primary, input, chosen);
  if (entry === undefined) {
    return primaryNamed(repo.primary, input) === undefined
      ? `no worktree named ${input}`
      : `${input} is the primary clone, which weka won't remove`;
  }
  if (isInside(repo.cwd, entry.path)) {
    return `you're inside ${entry.label} (${entry.path}). cd out of it first, then run weka rm again.`;
  }
  return entry;
}

/** Why `weka rm` won't remove a worktree in its current state, if it won't. */
function stateRefusal(
  repo: Repo,
  entry: Entry,
  options: RemovalOptions,
): string | undefined {
  const { allowed, reasons } = decideRemoval(
    entryState(repo.primary, entry, repo.base),
    options,
  );
  if (allowed) return undefined;
  return [
    `${entry.label} has ${reasons.join(", ")}.`,
    ...reasons.map((reason) => `  - ${reason}`),
    "Pass --force to remove it anyway.",
  ].join("\n");
}

/** What `weka rm` prints after `removeOne`. */
function removalResult(
  entry: Entry,
  removal: Removal,
  { deleteBranch }: RemovalOptions,
  /** Lines for warnings that the user hasn't seen yet. */
  unseen: string,
): RunResult {
  switch (removal.status) {
    case "refused":
      return fail(`weka rm: can't remove ${entry.label}: ${removal.problem}`);
    case "failed":
      return fail(`weka rm: ${entry.label}: ${removal.error}\n${KEPT}`);
    case "kept": {
      const { error, gone, warning } = removal;
      const already =
        gone === "" ? "" : `\nThese were already removed:\n${gone.trimEnd()}`;
      return fail(`${unseen}${warning}weka rm: ${error}${already}`);
    }
    case "partly":
      return fail(
        `${unseen}${removal.warning}Removed worktree ${entry.path}, but ${removal.error}`,
      );
    case "removed":
      break;
  }
  const branch =
    entry.branch === undefined
      ? ""
      : `${deleteBranch ? "Deleted" : "Kept"} branch ${entry.branch}\n`;
  return ok(
    `Removed worktree ${entry.path}\n${removal.gone}${branch}`,
    unseen + removal.warning,
  );
}

export async function removeWorktreeCommand(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  let options = removalOptions(
    parsed,
    parsed.flags.includes("--delete-branch"),
  );
  const yes = parsed.flags.includes("--yes");
  const input = parsed.positionals[0];
  if (input === undefined) return fail("weka rm needs a branch or name");
  let fetched = "";
  const run = async (): Promise<RunResult> => {
    const repo = locate(context);
    if (typeof repo === "string") return fail(repo);

    const entry = entryToRemove(repo, input, parsed.worktree);
    if (typeof entry === "string") return fail(`weka rm: ${entry}`);

    fetched = fetchWarning(repo);
    const refusal = stateRefusal(repo, entry, options);
    if (refusal !== undefined) return fail(`weka rm: ${refusal}`);

    let plan = planRemoval(repo.primary, entry, options);
    if (plan.problem !== undefined) {
      return fail(`weka rm: can't remove ${entry.label}: ${plan.problem}`);
    }

    if (!yes) {
      const answers = await askToRemove(context, options, [{ entry, plan }], {
        before: `${fetched}${warningLines(plan.warnings)}`,
        after: "",
        branchDecided: options.deleteBranch,
      });
      // The question showed it.
      fetched = "";
      if (answers === undefined) return fail("Aborted");
      options = answers;
      plan = keepingImages(plan, options);
    }

    const removal = await removeOne(repo, { entry, plan }, options);
    // The question already showed the plan's warnings.
    const unseen = yes ? warningLines(plan.warnings) : "";
    return removalResult(entry, removal, options, unseen);
  };
  let result: RunResult;
  try {
    result = await run();
  } catch (error) {
    result = fail(`weka rm: ${errorMessage(error)}`);
  }
  return { ...result, stderr: `${fetched}${result.stderr}` };
}

/** The line that says a pruned worktree's branch is still there, if it is. */
function keptBranch(entry: Entry, { deleteBranch }: RemovalOptions): string {
  return deleteBranch || entry.branch === undefined
    ? ""
    : `  Kept branch ${entry.branch}\n`;
}

/** What `weka prune` does with each candidate. */
interface Sorted {
  removable: Removable[];
  /** Those that can't be removed, even with `--force`. */
  blocked: { entry: Entry; problem: string }[];
  skipped: { entry: Entry; reasons: string[] }[];
}

function sortCandidates(
  repo: Repo,
  candidates: readonly PruneCandidate[],
  options: RemovalOptions,
): Sorted {
  const sorted: Sorted = { removable: [], blocked: [], skipped: [] };
  for (const { entry, reason, state } of candidates) {
    if (isInside(repo.cwd, entry.path)) {
      sorted.skipped.push({
        entry,
        reasons: ["it is the worktree you are in"],
      });
      continue;
    }
    const decision = decideRemoval(state, options);
    if (!decision.allowed) {
      sorted.skipped.push({ entry, reasons: decision.reasons });
      continue;
    }
    const plan = planRemoval(repo.primary, entry, options);
    if (plan.problem === undefined) {
      sorted.removable.push({ entry, reason, plan });
    } else {
      sorted.blocked.push({ entry, problem: plan.problem });
    }
  }
  return sorted;
}

function skippedLines(skipped: Sorted["skipped"]): string {
  if (skipped.length === 0) return "";
  const lines = skipped.map(
    ({ entry, reasons }) =>
      `  ${entry.label} (${entry.path}): ${reasons.join(", ")}\n`,
  );
  return `Skipped:\n${lines.join("")}Pass --force to remove skipped worktrees anyway.\n`;
}

/** What `weka prune` prints for one worktree after `removeOne`. */
function pruneLines(
  { entry, reason }: Removable,
  removal: Removal,
  options: RemovalOptions,
): { stdout: string; stderr: string } {
  switch (removal.status) {
    case "refused":
      return {
        stdout: "",
        stderr: `weka prune: can't remove ${entry.label}: ${removal.problem}\n`,
      };
    case "failed":
      return {
        stdout: "",
        stderr: `weka prune: ${entry.label}: ${removal.error}\n${KEPT}\n`,
      };
    case "kept": {
      const { error, gone, warning } = removal;
      const already = gone === "" ? "" : `These were already removed:\n${gone}`;
      return {
        stdout: "",
        stderr: `${warning}weka prune: couldn't remove ${entry.label}: ${error}\n${already}`,
      };
    }
    case "partly":
      return {
        stdout: "",
        stderr: `${removal.warning}weka prune: Removed worktree ${entry.path}, but ${removal.error}\n`,
      };
    case "removed":
      break;
  }
  return {
    stdout: `Removed ${entry.label} (${reason}): ${entry.path}\n${removal.gone}${keptBranch(entry, options)}`,
    stderr: removal.warning,
  };
}

/** Removes the worktrees one after another. One that fails doesn't stop the rest. */
async function removeAll(
  repo: Repo,
  removable: readonly Removable[],
  options: RemovalOptions,
): Promise<{
  stdout: string;
  stderr: string;
  /** How many worktrees are gone, including those where something else failed. */
  pruned: number;
  failures: number;
}> {
  const result = { stdout: "", stderr: "", pruned: 0, failures: 0 };
  for (const item of removable) {
    // One at a time: each release takes the registry's lock.
    // oxlint-disable-next-line no-await-in-loop
    const removal = await removeOne(repo, item, options);
    const { stdout, stderr } = pruneLines(item, removal, options);
    result.stdout += stdout;
    result.stderr += stderr;
    if (removal.status !== "removed") result.failures++;
    if (removal.status === "removed" || removal.status === "partly") {
      result.pruned++;
    }
  }
  return result;
}

/** Fetches from origin, and returns a warning line when that fails, else nothing. */
function fetchWarning(repo: Repo): string {
  const fetched = fetchPrune(repo.primary);
  return fetched.ok
    ? ""
    : `warning: couldn't fetch from origin, so branch state may be stale: ${fetched.stderr}\n`;
}

export async function pruneWorktrees(
  parsed: Parsed,
  context: Context,
): Promise<RunResult> {
  const dryRun = parsed.flags.includes("--dry-run");
  let options = removalOptions(parsed, true);
  try {
    const repo = locate(context);
    if (typeof repo === "string") return fail(repo);

    let stderr = dryRun ? "" : fetchWarning(repo);
    const candidates = pruneCandidates(repo.primary, {
      all: parsed.flags.includes("--all"),
      atDefault: parsed.flags.includes("--at-default"),
      base: repo.base,
    });
    const sorted = sortCandidates(repo, candidates, options);
    const { blocked } = sorted;
    let { removable } = sorted;
    const planWarnings = warningLines(
      removable.flatMap((c) => c.plan.warnings),
    );
    const blockedLines = blocked
      .map(
        ({ entry, problem }) =>
          `weka prune: can't remove ${entry.label}: ${problem}\n`,
      )
      .join("");
    let skippedNote = skippedLines(sorted.skipped);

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
      return blocked.length > 0
        ? {
            exitCode: 1,
            stdout: skippedNote,
            stderr: `${stderr}${blockedLines}`,
          }
        : ok(`Nothing to prune.\n${skippedNote}`, stderr);
    }

    if (parsed.flags.includes("--yes")) {
      stderr += `${blockedLines}${planWarnings}`;
    } else {
      const answers = await askToRemove(context, options, removable, {
        before: `${stderr}${planWarnings}${blockedLines}`,
        after: skippedNote,
        branchDecided: false,
      });
      // The question showed the fetch warning.
      stderr = "";
      if (answers === undefined) {
        return { exitCode: 1, stdout: "", stderr: "Aborted\n" };
      }
      options = answers;
      removable = removable.map((c) => ({
        ...c,
        plan: keepingImages(c.plan, answers),
      }));
      // The list above the questions had them.
      skippedNote = "";
    }

    const result = await removeAll(repo, removable, options);
    const total = removable.length + blocked.length;
    return {
      exitCode: result.failures + blocked.length > 0 ? 1 : 0,
      stdout: `${result.stdout}Pruned ${result.pruned} of ${total} worktrees.\n${skippedNote}`,
      stderr: stderr + result.stderr,
    };
  } catch (error) {
    return fail(`weka prune: ${errorMessage(error)}`);
  }
}
