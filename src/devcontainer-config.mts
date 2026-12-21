import { shortHash, slugify } from "./names.mts";

/** The label that marks a container as weka's, with the repository and worktree it belongs to. */
export const LABEL_REPO = "weka.repo";
export const LABEL_WORKTREE = "weka.worktree";

const WEKA_LABELS = new Set<string>([LABEL_REPO, LABEL_WORKTREE]);

export interface PortMapping {
  /** The port the dev container listens on. */
  container: number;
  /** The host port weka reserved for it. */
  host: number;
}

export interface GenerateInput {
  /** The `devcontainer` section of `weka.json`, or undefined when there is none. */
  devcontainer: Readonly<Record<string, unknown>> | undefined;
  /** The primary clone's absolute path. */
  repo: string;
  /** The worktree's slug (its folder name). */
  worktree: string;
  /** The worktree's absolute path. */
  worktreePath: string;
  /** The repository's common git directory (`git rev-parse --git-common-dir`, absolute). */
  gitCommonDir: string;
  /** Named ports from `weka.json`, with their reserved host ports. */
  ports: Readonly<Record<string, PortMapping>>;
}

export interface Generated {
  /** The content of `.devcontainer/devcontainer.json`. */
  devcontainer: Record<string, unknown>;
  /** The content of a Compose override file, for Compose-based configs. Written next to devcontainer.json. */
  composeOverride: string | undefined;
}

/** The file name weka gives the Compose override, written beside the generated devcontainer.json. */
export const COMPOSE_OVERRIDE_FILE = "weka.compose.override.yml";

/** The name of the container for a worktree. It can't collide with another repository's, because the repository's path is hashed in. */
export function containerName(repo: string, worktree: string): string {
  return `weka-${shortHash(repo)}-${slugify(worktree)}`;
}

/**
 * The Compose project name for a worktree: lowercase letters, digits, `-` and
 * `_`. The hash of the container name keeps it unique per worktree.
 */
export function composeProjectName(repo: string, worktree: string): string {
  const name = containerName(repo, worktree);
  return `${name.toLowerCase().replace(/[^a-z0-9]/g, "-")}-${shortHash(name)}`;
}

/** `WEB_APP` for `web-app`. */
export function envSuffix(portName: string): string {
  return portName.toUpperCase().replaceAll("-", "_");
}

/** Where a host path is mounted inside the container. On Windows `C:\a\b` becomes `/c/a/b`. */
export function containerPath(hostPath: string): string {
  const normal = hostPath.replaceAll("\\", "/");
  const drive = /^([A-Za-z]):\/(.*)$/.exec(normal);
  return drive ? `/${drive[1]!.toLowerCase()}/${drive[2]}` : normal;
}

function mountString(source: string, target: string): string {
  return `source=${source},target=${target},type=bind`;
}

function asArray(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

/** `base` then each of `extra` that isn't already in it. Entries are compared by their JSON. */
function mergeArrays(base: unknown[], extra: unknown[]): unknown[] {
  const seen = new Set<string>();
  const merged: unknown[] = [];
  for (const entry of [...base, ...extra]) {
    const id = JSON.stringify(entry);
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(entry);
  }
  return merged;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value));
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

/** Whether a `key=value` label (or a bare key) is one weka sets itself. */
function isWekaLabel(entry: string): boolean {
  const equals = entry.indexOf("=");
  const key = equals === -1 ? entry : entry.slice(0, equals);
  return WEKA_LABELS.has(key);
}

/** Environment keys in weka's port namespace. weka alone sets these. */
function isWekaPortEnv(key: string): boolean {
  return key.startsWith("WEKA_PORT_") || key.startsWith("WEKA_HOST_PORT_");
}

/**
 * Drops the `--name` and weka-label flags from a user's runArgs, each with its
 * value, and keeps every other arg in order. A flag that takes a value only
 * takes the next token when that token isn't a flag; a dangling flag is dropped
 * alone, so it never swallows the flag after it.
 */
function withoutWekaRunArgs(args: unknown[]): unknown[] {
  const kept: unknown[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== "string") {
      kept.push(arg);
      continue;
    }
    if (arg === "--name" || arg === "--label" || arg === "-l") {
      const next = args[i + 1];
      const hasValue = typeof next === "string" && !next.startsWith("-");
      if (!hasValue) continue;
      if (arg === "--name" || isWekaLabel(next)) {
        i++;
        continue;
      }
      kept.push(arg);
      continue;
    }
    if (arg.startsWith("--name=")) continue;
    if (
      arg.startsWith("--label=") &&
      isWekaLabel(arg.slice("--label=".length))
    ) {
      continue;
    }
    if (arg.startsWith("-l") && isWekaLabel(arg.slice("-l".length))) continue;
    kept.push(arg);
  }
  return kept;
}

/**
 * Builds a worktree's `.devcontainer/devcontainer.json` from the `devcontainer`
 * section plus the fields weka owns. weka's values always win over the
 * section's, and `mounts`, `runArgs`, `containerEnv` and (for Compose)
 * `dockerComposeFile` are merged rather than replaced. The result depends only
 * on the input, so generating twice gives the same file.
 */
export function generateDevcontainer(input: GenerateInput): Generated {
  const user = { ...input.devcontainer };
  const name = containerName(input.repo, input.worktree);
  const labels = {
    [LABEL_REPO]: shortHash(input.repo),
    [LABEL_WORKTREE]: input.worktree,
  };
  const composeFiles = user["dockerComposeFile"];
  const isCompose =
    typeof composeFiles === "string" || isStringList(composeFiles);

  const workspace = `/workspaces/${slugify(input.worktree)}`;
  const gitTarget = containerPath(input.gitCommonDir);
  const mounts = [mountString(input.gitCommonDir, gitTarget)];

  const containerEnv: Record<string, string> = {};
  for (const [portName, mapping] of Object.entries(input.ports)) {
    const suffix = envSuffix(portName);
    containerEnv[`WEKA_PORT_${suffix}`] = String(mapping.container);
    containerEnv[`WEKA_HOST_PORT_${suffix}`] = String(mapping.host);
  }

  const portSpecs = Object.values(input.ports).map(
    (mapping) => `${mapping.host}:${mapping.container}`,
  );

  const userEnv = Object.entries(asRecord(user["containerEnv"])).filter(
    ([key]) => !isWekaPortEnv(key),
  );
  const containerEnvOut: Record<string, unknown> = {
    ...Object.fromEntries(userEnv),
    ...containerEnv,
  };
  const result: Record<string, unknown> = {
    ...user,
    name,
    containerEnv: containerEnvOut,
    mounts: mergeArrays(asArray(user["mounts"]), mounts),
  };
  if (Object.keys(containerEnvOut).length === 0) {
    delete result["containerEnv"];
  }
  // weka owns the published ports; the non-Compose branch sets them again below.
  delete result["appPort"];
  // weka owns the workspace mount too: the Compose service mounts it instead.
  if (isCompose) delete result["workspaceMount"];
  let composeOverride: string | undefined;
  if (isCompose) {
    const service = user["service"];
    if (typeof service !== "string") {
      throw new Error(
        "a Compose-based devcontainer needs a 'service' (the service weka publishes ports on)",
      );
    }
    // Set in place, so the key keeps its position in the output.
    result["dockerComposeFile"] = mergeArrays(asArray(composeFiles), [
      COMPOSE_OVERRIDE_FILE,
    ]);
    // The workspace is mounted by the Compose service, so only the folder is set.
    const userFolder = user["workspaceFolder"];
    const workspaceFolder: string =
      typeof userFolder === "string" ? userFolder : workspace;
    result["workspaceFolder"] = workspaceFolder;
    const lines = [
      `name: ${yamlString(composeProjectName(input.repo, input.worktree))}`,
      "services:",
    ];
    lines.push(`  ${yamlString(service)}:`);
    lines.push("    labels:");
    for (const [key, value] of Object.entries(labels)) {
      lines.push(`      ${yamlString(key)}: ${yamlString(value)}`);
    }
    if (portSpecs.length > 0) {
      lines.push("    ports:");
      for (const spec of portSpecs) lines.push(`      - ${yamlString(spec)}`);
    }
    lines.push("    volumes:");
    lines.push(
      `      - ${yamlString(`${input.worktreePath}:${workspaceFolder}:cached`)}`,
    );
    composeOverride = `${lines.join("\n")}\n`;
  } else {
    // Only a string or a list of strings is a Compose file reference.
    delete result["dockerComposeFile"];
    result["workspaceFolder"] = workspace;
    result["workspaceMount"] = mountString(input.worktreePath, workspace);
    // weka's own --name and labels go after the user's, which lose theirs.
    result["runArgs"] = [
      ...withoutWekaRunArgs(asArray(user["runArgs"])),
      "--name",
      name,
      ...Object.entries(labels).flatMap(([key, value]) => [
        "--label",
        `${key}=${value}`,
      ]),
    ];
    if (portSpecs.length > 0) result["appPort"] = portSpecs;
  }

  return { devcontainer: result, composeOverride };
}

/** The text written to `.devcontainer/devcontainer.json`. */
export function renderDevcontainer(generated: Generated): string {
  return `${JSON.stringify(generated.devcontainer, null, 2)}\n`;
}
