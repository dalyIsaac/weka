import { createHash } from "node:crypto";

import { VSCODE_AREAS, type Colour } from "./colour.mts";
import { ownedFieldProblems, type Config } from "./config.mts";
import { wekaVariables, type EnvEntries } from "./env.mts";
import { GIT_SETTINGS } from "./git-settings.mts";
import { CREDENTIAL_HELPER } from "./github.mts";
import { PERSIST_DIR } from "./harnesses.mts";
import { HISTORY_DIR } from "./history.mts";
import { shortHash, slugify } from "./names.mts";

/** The label that marks a container as weka's, with the repository and worktree it belongs to. */
export const LABEL_REPO = "weka.repo";
export const LABEL_WORKTREE = "weka.worktree";
/** The label that records the hash of the configuration a container was made from (see configHash). */
export const LABEL_CONFIG = "weka.config";

/**
 * The files weka writes in a worktree's git admin directory and mounts over the
 * ones that hold host paths: the worktree's `.git` file and the admin
 * directory's `gitdir` file.
 */
export const GITFILE_COPY = "weka-gitfile";
export const GITDIR_COPY = "weka-gitdir";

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
  /** The worktree's own git admin directory, absolute (for example `<gitCommonDir>/worktrees/w`). */
  gitDir: string;
  /** The value of the weka.config label (see configHash). Without it there is no such label. */
  configHash?: string;
  /** The worktree's colour, for its VS Code window. Without it no colours are added. */
  colour?: Colour;
  /** Named ports from `weka.json`, with their reserved host ports. */
  ports: Readonly<Record<string, PortMapping>>;
  /** remoteEnv entries that weka adds. The section's own win. */
  remoteEnv?: Readonly<Record<string, string>>;
  /** The volume to mount for the harnesses' folders. It must exist already. */
  harnessVolume?: string;
  /** The folder on the host to mount for shell history. It must exist already. */
  historyFolder?: string;
  /** The `env` section's variables. They replace those of the section with the same names. */
  env?: EnvEntries;
  /** Whether to take away the right to send raw packets, which get around the network rules. */
  limitNetwork?: boolean;
  /** What the container needs with Podman (see podmanOptions). */
  podman?: PodmanOptions | undefined;
}

/** The container's user, from the `podman` section. */
type PodmanIds = NonNullable<Config["podman"]>;

export interface PodmanOptions {
  /** The user namespace that lets a user other than root write to the mounted folders. */
  userns?: string | undefined;
}

/** The id that the first user in an image usually has. */
const FIRST_USER = 1000;

/**
 * Gives the Podman machine's user, who owns the files on the Windows drives, the
 * id of the container's user. The dev container CLI only matches the ids of the
 * two users on Linux.
 */
function windowsUserns({ uid = FIRST_USER, gid = uid }: PodmanIds): string {
  return `keep-id:uid=${uid},gid=${gid}`;
}

/**
 * What the dev container needs with Podman, or undefined when that is nothing.
 * The user's own user namespace wins. Podman has keep-id only without root, and
 * it would lock a root user out of the workspace. On Linux, the dev container
 * CLI does the same for a container without Compose.
 */
export function podmanOptions(
  devcontainer: Readonly<Record<string, unknown>>,
  /** The dev container's Compose service, or undefined without Compose. */
  service: { userns_mode?: string | undefined } | undefined,
  engine: { platform: NodeJS.Platform; isRootless: () => boolean },
  ids: PodmanIds = {},
): PodmanOptions | undefined {
  const { platform, isRootless } = engine;
  const windows = platform === "win32";
  if (!windows && (platform !== "linux" || service === undefined)) {
    return undefined;
  }
  const user = devcontainer["remoteUser"] ?? devcontainer["containerUser"];
  const isRoot = user === undefined || user === "root" || user === "0";
  const hasOwn =
    service === undefined
      ? asArray(devcontainer["runArgs"]).some((arg) =>
          /^--(userns|[ug]idmap)(=|$)/.test(String(arg)),
        )
      : service.userns_mode !== undefined;
  if (!isRoot && !hasOwn && isRootless()) {
    return { userns: windows ? windowsUserns(ids) : "keep-id" };
  }
  return windows ? undefined : {};
}

export interface Generated {
  /** The content of `.devcontainer/devcontainer.json`. */
  devcontainer: Record<string, unknown>;
  /** The content of a Compose override file, for Compose-based configs. Written next to devcontainer.json. */
  composeOverride: string | undefined;
  /** Files the caller writes on the host, at absolute paths, before the container starts. The mounts use them. */
  gitFiles: { path: string; content: string }[];
}

/** The file name weka gives the Compose override, written beside the generated devcontainer.json. */
export const COMPOSE_OVERRIDE_FILE = "weka.compose.override.yml";

/**
 * A short hash of `parts`, for the weka.config label. It hashes their JSON, so
 * the same text split differently gives a different hash.
 */
export function configHash(parts: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify(parts), "utf8")
    .digest("hex")
    .slice(0, 16);
}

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

/** Where a host path is mounted inside the container. On Windows `C:\a\b` becomes `/c/a/b`. */
export function containerPath(hostPath: string): string {
  const normal = hostPath.replaceAll("\\", "/");
  const drive = /^([A-Za-z]):\/(.*)$/.exec(normal);
  return drive ? `/${drive[1]!.toLowerCase()}/${drive[2]}` : normal;
}

function mountString(source: string, target: string, type = "bind"): string {
  return `source=${source},target=${target},type=${type}`;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : {};
}

/**
 * `value` with the object at `path` in it changed by `change`, and missing
 * objects on the way added. When something there isn't an object, `value` is
 * returned as it is.
 */
function changeAt(
  value: unknown,
  path: readonly string[],
  change: (found: Record<string, unknown>) => Record<string, unknown>,
): unknown {
  if (value !== undefined && !isRecord(value)) return value;
  const found = value ?? {};
  const [key, ...rest] = path;
  if (key === undefined) return change(found);
  return { ...found, [key]: changeAt(found[key], rest, change) };
}

/**
 * Adds `colour` to the user's `workbench.colorCustomizations`. An area where
 * the user has set any colour, for every theme or in a `[Theme]` block, is left
 * to them: weka's text could be unreadable on their background.
 */
function addColour(
  user: Record<string, unknown>,
  colour: Colour,
): Record<string, unknown> {
  const taken = new Set(
    Object.entries(user).flatMap(([key, value]) =>
      key.startsWith("[") && isRecord(value) ? Object.keys(value) : [key],
    ),
  );
  const result = { ...user };
  for (const { background, foregrounds } of VSCODE_AREAS) {
    if ([background, ...foregrounds].some((key) => taken.has(key))) continue;
    result[background] = colour.background;
    for (const key of foregrounds) result[key] = colour.foreground;
  }
  return result;
}

/**
 * Stops VS Code forwarding the host ports again from inside the container,
 * where nothing listens on them. That gives a dead address, such as when a link
 * to one is followed. `ignore` covers ports read from a program's output, and
 * `forwardOnOpen` covers links, which forward a port whether it is ignored or
 * not. The user's own settings win.
 */
function addPortSettings(
  user: Record<string, unknown>,
  ports: Readonly<Record<string, PortMapping>>,
): Record<string, unknown> {
  const ignored = Object.fromEntries(
    Object.values(ports).map(({ host }) => [
      String(host),
      { onAutoForward: "ignore" },
    ]),
  );
  return {
    "remote.forwardOnOpen": false,
    ...user,
    "remote.portsAttributes": changeAt(
      user["remote.portsAttributes"],
      [],
      (found) => ({ ...ignored, ...found }),
    ),
  };
}

/**
 * The devcontainer section with weka's VS Code settings added: those for the
 * ports, if there are any, and `colour`, if given.
 */
function withVsCodeSettings(
  section: Record<string, unknown>,
  { ports, colour }: Pick<GenerateInput, "ports" | "colour">,
): Record<string, unknown> {
  const hasPorts = Object.keys(ports).length > 0;
  if (!hasPorts && colour === undefined) return section;
  const customizations = changeAt(
    section["customizations"],
    ["vscode", "settings"],
    (found) => {
      const settings = hasPorts ? addPortSettings(found, ports) : found;
      if (colour === undefined) return settings;
      const key = "workbench.colorCustomizations";
      return asRecord(
        changeAt(settings, [key], (colours) => addColour(colours, colour)),
      );
    },
  );
  return { ...section, customizations };
}

/** `file` in the host directory `dir`, joined with the separator `dir` uses. */
function hostJoin(dir: string, file: string): string {
  const separator = dir.includes("/") ? "/" : "\\";
  return `${dir}${separator}${file}`;
}

/**
 * containerEnv entries that add `settings` to git's configuration through
 * GIT_CONFIG_COUNT, GIT_CONFIG_KEY_n and GIT_CONFIG_VALUE_n. They are numbered
 * after the ones `env` already has, so those keep working. Without a valid
 * count in `env`, numbering starts at 0.
 */
function gitConfigEnv(
  env: Record<string, unknown>,
  settings: ReadonlyArray<readonly [key: string, value: string]>,
): Record<string, string> {
  const count = env["GIT_CONFIG_COUNT"];
  const isCount =
    (typeof count === "number" ||
      (typeof count === "string" && /^\d+$/.test(count))) &&
    Number.isSafeInteger(Number(count)) &&
    Number(count) >= 0;
  const start = isCount ? Number(count) : 0;
  const out: Record<string, string> = {
    GIT_CONFIG_COUNT: String(start + settings.length),
  };
  settings.forEach(([key, value], index) => {
    out[`GIT_CONFIG_KEY_${start + index}`] = key;
    out[`GIT_CONFIG_VALUE_${start + index}`] = value;
  });
  return out;
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

/** What the Compose override calls the harnesses' volume. */
const VOLUME_KEY = "weka-harnesses";

/** The Compose override's lines that mount and declare the harnesses' volume. */
function volumeLines(volume: string | undefined): {
  mount: string[];
  declaration: string[];
} {
  if (volume === undefined) return { mount: [], declaration: [] };
  return {
    mount: [`      - ${yamlString(`${VOLUME_KEY}:${PERSIST_DIR}`)}`],
    declaration: [
      "volumes:",
      `  ${yamlString(VOLUME_KEY)}:`,
      `    name: ${yamlString(volume)}`,
      // Or Compose would make one for each worktree.
      "    external: true",
    ],
  };
}

/** The remoteEnv field, if it has any entries: the harnesses', then the section's own, then the `env` section's. */
function remoteEnvField(
  input: GenerateInput,
  user: Record<string, unknown>,
): Record<string, unknown> {
  const remoteEnv = {
    ...input.remoteEnv,
    ...asRecord(user["remoteEnv"]),
    ...input.env?.remoteEnv,
  };
  return Object.keys(remoteEnv).length > 0 ? { remoteEnv } : {};
}

/** The harnesses' volume as a mount. Compose services mount it themselves. */
function volumeMounts(
  volume: string | undefined,
  isCompose: boolean,
): string[] {
  return volume === undefined || isCompose
    ? []
    : [mountString(volume, PERSIST_DIR, "volume")];
}

/** The mount for shell history. For Compose, the dev container CLI adds it to the service. */
function historyMounts(folder: string | undefined): string[] {
  return folder === undefined ? [] : [mountString(folder, HISTORY_DIR)];
}

function capLines(limitNetwork = false): string[] {
  return limitNetwork
    ? ["    cap_drop:", `      - ${yamlString("NET_RAW")}`]
    : [];
}

function capArgs(limitNetwork = false): string[] {
  return limitNetwork ? ["--cap-drop=NET_RAW"] : [];
}

/** What a Compose service needs with Podman, as the dev container CLI gives other containers on Linux. */
function podmanLines(podman: PodmanOptions | undefined): string[] {
  if (podman === undefined) return [];
  return [
    // SELinux would refuse access to the mounted folders.
    "    security_opt:",
    `      - ${yamlString("label=disable")}`,
    ...(podman.userns === undefined
      ? []
      : [`    userns_mode: ${yamlString(podman.userns)}`]),
  ];
}

function podmanArgs(podman: PodmanOptions | undefined): string[] {
  return podman?.userns === undefined ? [] : [`--userns=${podman.userns}`];
}

/** The Compose file that adds what weka needs to the user's `service`. */
function overrideText(
  input: GenerateInput,
  service: string,
  given: {
    labels: Readonly<Record<string, string>>;
    portSpecs: readonly string[];
    workspaceFolder: string;
  },
): string {
  const { labels, portSpecs, workspaceFolder } = given;
  const volume = `${input.worktreePath}:${workspaceFolder}:cached`;
  const harnessLines = volumeLines(input.harnessVolume);
  const lines = [
    `name: ${yamlString(composeProjectName(input.repo, input.worktree))}`,
    "services:",
    `  ${yamlString(service)}:`,
    "    labels:",
    ...Object.entries(labels).map(
      ([key, value]) => `      ${yamlString(key)}: ${yamlString(value)}`,
    ),
    ...(portSpecs.length > 0 ? ["    ports:"] : []),
    ...portSpecs.map((spec) => `      - ${yamlString(spec)}`),
    ...capLines(input.limitNetwork),
    "    volumes:",
    // Compose reads `$` as the start of a variable, and `$$` as a `$`.
    `      - ${yamlString(volume.replaceAll("$", "$$$$"))}`,
    ...harnessLines.mount,
    ...podmanLines(input.podman),
    ...harnessLines.declaration,
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Builds a worktree's `.devcontainer/devcontainer.json` from the `devcontainer`
 * section plus the fields weka owns. A section that sets something weka owns
 * (see ownedFieldProblems) is an error and throws. weka's `name`, `appPort`
 * and `workspaceMount` replace the section's, and `mounts`, `runArgs`,
 * `containerEnv`, `remoteEnv` and (for Compose) `dockerComposeFile` are merged rather than
 * replaced. The worktree's colour, and settings that keep VS Code off the host
 * ports, are added to the VS Code settings in `customizations`, where the user's
 * own settings win.
 *
 * Git works in the container because the git common directory is mounted, and
 * copies of the two files that hold host paths are mounted over the originals
 * (the caller writes them, see `gitFiles`). The primary clone, whose git admin
 * directory is the common one, holds no host paths, so it has no copies. containerEnv marks the workspace as
 * a safe directory and stops automatic gc from pruning other worktrees, whose
 * folders the container can't see.
 *
 * The function writes nothing, and the result depends only on the input, so
 * generating twice gives the same file.
 */
export function generateDevcontainer(input: GenerateInput): Generated {
  const problems = [
    ...new Set(
      ownedFieldProblems(input.devcontainer ?? {}).map(
        (problem) => problem.message,
      ),
    ),
  ];
  if (problems.length > 0) {
    throw new Error(
      `the devcontainer section conflicts with weka: ${problems.join("; ")}`,
    );
  }
  const user = withVsCodeSettings({ ...input.devcontainer }, input);
  const name = containerName(input.repo, input.worktree);
  const labels: Record<string, string> = {
    [LABEL_REPO]: shortHash(input.repo),
    [LABEL_WORKTREE]: input.worktree,
  };
  if (input.configHash !== undefined) labels[LABEL_CONFIG] = input.configHash;
  const composeFiles = user["dockerComposeFile"];
  const isCompose =
    typeof composeFiles === "string" || isStringList(composeFiles);

  const workspace = `/workspaces/${slugify(input.worktree)}`;
  // Compose services mount the workspace themselves, so the user may choose where.
  const userFolder = user["workspaceFolder"];
  const workspaceFolder =
    isCompose && typeof userFolder === "string" ? userFolder : workspace;
  // Without any trailing slash: git compares safe.directory with the plain path.
  const folder = workspaceFolder.replace(/\/+$/, "");

  const gitTarget = containerPath(input.gitCommonDir);
  const gitAdminTarget = containerPath(input.gitDir);
  const gitfile = {
    path: hostJoin(input.gitDir, GITFILE_COPY),
    content: `gitdir: ${gitAdminTarget}\n`,
  };
  const gitdir = {
    path: hostJoin(input.gitDir, GITDIR_COPY),
    content: `${folder}/.git\n`,
  };
  // The primary clone's `.git` is the common directory itself.
  const copies =
    input.gitDir === input.gitCommonDir
      ? []
      : [
          { ...gitfile, target: `${folder}/.git` },
          { ...gitdir, target: `${gitAdminTarget}/gitdir` },
        ];
  const mounts = [
    ...volumeMounts(input.harnessVolume, isCompose),
    mountString(input.gitCommonDir, gitTarget),
    ...copies.map(({ path, target }) => mountString(path, target)),
    ...historyMounts(input.historyFolder),
  ];

  // Without an address, Docker listens on every network interface of the host.
  const portSpecs = Object.values(input.ports).map(
    (mapping) => `127.0.0.1:${mapping.host}:${mapping.container}`,
  );

  const userEnv = asRecord(user["containerEnv"]);
  const containerEnvOut: Record<string, unknown> = {
    ...userEnv,
    ...input.env?.containerEnv,
    ...wekaVariables(input.ports),
    ...gitConfigEnv(userEnv, [
      ["safe.directory", folder || "/"],
      ["gc.worktreePruneExpire", "never"],
      CREDENTIAL_HELPER,
      // Written when the container starts. git ignores it while it is missing.
      ["include.path", GIT_SETTINGS],
    ]),
  };
  const result: Record<string, unknown> = {
    // Otherwise closing the VS Code window stops the container. The section wins.
    shutdownAction: "none",
    ...user,
    name,
    containerEnv: containerEnvOut,
    mounts: mergeArrays(asArray(user["mounts"]), mounts),
  };
  Object.assign(result, remoteEnvField(input, user));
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
    result["workspaceFolder"] = workspaceFolder;
    composeOverride = overrideText(input, service, {
      labels,
      portSpecs,
      workspaceFolder,
    });
  } else {
    // Only a string or a list of strings is a Compose file reference.
    delete result["dockerComposeFile"];
    result["workspaceFolder"] = workspaceFolder;
    result["workspaceMount"] = mountString(input.worktreePath, workspace);
    // weka's own --name and labels go after the user's.
    result["runArgs"] = [
      ...asArray(user["runArgs"]),
      ...capArgs(input.limitNetwork),
      ...podmanArgs(input.podman),
      "--name",
      name,
      ...Object.entries(labels).flatMap(([key, value]) => [
        "--label",
        `${key}=${value}`,
      ]),
    ];
    if (portSpecs.length > 0) result["appPort"] = portSpecs;
  }

  return {
    devcontainer: result,
    composeOverride,
    gitFiles: copies.map(({ path, content }) => ({ path, content })),
  };
}

/** The text written to `.devcontainer/devcontainer.json`. */
export function renderDevcontainer(generated: Generated): string {
  return `${JSON.stringify(generated.devcontainer, null, 2)}\n`;
}
