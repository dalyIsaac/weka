import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { parse, type ParseError } from "jsonc-parser";

import { stripBom } from "./config.mts";
import { LABEL_REPO } from "./devcontainer-config.mts";
import { exec } from "./exec.mts";
import {
  CLAUDE_SETTINGS,
  CLAUDE_STATE,
  PERSIST_DIR,
  claudeIsSignedIn,
  type CopyEntry,
  type Harness,
} from "./harnesses.mts";
import { shortHash } from "./names.mts";

type Json = Record<string, unknown>;
type Warn = (text: string) => void;

/** Claude Code's login. Never copied, wherever it is. */
const CREDENTIALS_FILE = ".credentials.json";

export const TOKEN_HINT =
  "Claude Code isn't signed in. Run 'claude setup-token' on your machine, set CLAUDE_CODE_OAUTH_TOKEN there to the token it prints, and run weka again.";

/** The volume that keeps the harnesses' folders for all of a repository's worktrees. */
export function harnessVolume(repo: string): string {
  return `weka-${shortHash(repo)}-harnesses`;
}

/** Makes the volume, unless it is there. Compose would name it after one worktree's project. */
export function createHarnessVolume(repo: string, cwd: string): void {
  const label = `${LABEL_REPO}=${shortHash(repo)}`;
  const name = harnessVolume(repo);
  const result = exec("docker", ["volume", "create", "--label", label, name], {
    cwd,
  });
  if (result.ok) return;
  // Podman fails when the volume is there already. Docker doesn't.
  if (exec("docker", ["volume", "inspect", name], { cwd }).ok) return;
  throw new Error(`docker volume create failed: ${result.stderr}`);
}

/** Where `path`, which starts with `~`, is on this machine. */
function hostPath(path: string, env: NodeJS.ProcessEnv): string {
  // Claude Code's own setting moves both of these.
  const claude = env["CLAUDE_CONFIG_DIR"];
  if (claude && path === "~/.claude.json") return join(claude, ".claude.json");
  if (claude && path.startsWith("~/.claude/")) {
    return join(claude, path.slice("~/.claude/".length));
  }
  return join(homedir(), path.slice("~/".length));
}

/**
 * Copies a file or folder. Follows symlinks, because dotfiles often are, and
 * skips broken ones, loops, sockets and Claude Code's login.
 */
function copyTree(from: string, to: string, above: readonly string[]): void {
  const stats = statSync(from, { throwIfNoEntry: false });
  if (stats?.isFile()) copyFileSync(from, to);
  if (!stats?.isDirectory()) return;
  const real = realpathSync(from);
  if (above.includes(real)) return;
  mkdirSync(to);
  for (const name of readdirSync(from)) {
    if (name.toLowerCase() === CREDENTIALS_FILE) continue;
    copyTree(join(from, name), join(to, name), [...above, real]);
  }
}

function parseObject(text: string): Json | undefined {
  const errors: ParseError[] = [];
  const value: unknown = parse(stripBom(text), errors, {
    allowTrailingComma: true,
  });
  return errors.length === 0 &&
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

/** The variables of a settings file's `env` whose names match `keep`. */
function keptEnv(host: Json, keep: RegExp): Json {
  const env = Object.fromEntries(
    Object.entries(Object(host["env"])).filter(([name]) => keep.test(name)),
  );
  return Object.keys(env).length > 0 ? { env } : {};
}

/**
 * The container's new JSON file: the keys that `entry` picks from the host's
 * file, with `only` on top of what else the container's file has.
 */
export function mergeJson(entry: CopyEntry, host: Json, container: Json): Json {
  const { only, omit = [] } = entry;
  const picked = Object.entries(host).filter(
    ([key]) => !omit.includes(key) && (only?.includes(key) ?? true),
  );
  const kept =
    only === undefined
      ? []
      : Object.entries(container).filter(([key]) => !only.includes(key));
  return {
    ...Object.fromEntries([...kept, ...picked]),
    ...(entry.keepEnv === undefined ? {} : keptEnv(host, entry.keepEnv)),
  };
}

/** Whether the Claude Code settings that weka copies turn Amazon Bedrock on. */
function settingsUseBedrock(
  harnesses: ReadonlyMap<string, Harness>,
  env: NodeJS.ProcessEnv,
): boolean {
  const entry = harnesses
    .get("claude")
    ?.copy.find(({ to }) => to === CLAUDE_SETTINGS);
  if (entry === undefined) return false;
  try {
    const host = parseObject(readFileSync(hostPath(entry.from, env), "utf8"));
    const copied = Object(mergeJson(entry, host ?? {}, {})["env"]);
    return ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_MANTLE"].some((name) =>
      /^(1|true|yes|on)$/i.test(String(copied[name])),
    );
  } catch {
    // Missing or unreadable. Copying it warns if there is a problem.
    return false;
  }
}

/** Whether the container's environment or the copied settings sign Claude Code in. */
export function isSignedIn(
  ...args: Parameters<typeof claudeIsSignedIn>
): boolean {
  const [harnesses, , , env] = args;
  return claudeIsSignedIn(...args) || settingsUseBedrock(harnesses, env);
}

const REFERENCE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;

/**
 * Leaves out the MCP servers whose `env` or `headers` have a value written in
 * them, which may be a secret, instead of a `${VARIABLE}`.
 */
export function withoutSecretServers(state: Json): {
  state: Json;
  skipped: string[];
} {
  const { mcpServers } = state;
  if (typeof mcpServers !== "object" || mcpServers === null) {
    return { state, skipped: [] };
  }
  const skipped: string[] = [];
  const servers = Object.entries(mcpServers).filter(([name, server]) => {
    const values = ["env", "headers"].flatMap((key): unknown[] =>
      Object.values(Reflect.get(Object(server), key) ?? {}),
    );
    const safe = values.every(
      (v) => typeof v === "string" && REFERENCE.test(v),
    );
    if (!safe) skipped.push(name);
    return safe;
  });
  return {
    state: { ...state, mcpServers: Object.fromEntries(servers) },
    skipped,
  };
}

/**
 * Claude Code's state once someone trusts `folder`. `weka up` has already run
 * the repository's own commands, so its question protects nothing.
 */
export function withTrust(state: Json, folder: string): Json {
  const projects: Json = { ...Object(state["projects"]) };
  const project: Json = { ...Object(projects[folder]) };
  return {
    ...state,
    projects: {
      ...projects,
      [folder]: { ...project, hasTrustDialogAccepted: true },
    },
  };
}

interface StageOptions {
  /** The host's environment. */
  env: NodeJS.ProcessEnv;
  /** Reads a file in the container. Empty when it is missing. */
  read: (path: string) => string;
  signedIn: boolean;
  /** The worktree's folder in the container. */
  folder: string;
  warn: Warn;
}

function stageJson(entry: CopyEntry, to: string, options: StageOptions): void {
  const { env, read, signedIn, folder, warn } = options;
  const from = hostPath(entry.from, env);
  const exists = statSync(from, { throwIfNoEntry: false })?.isFile() ?? false;
  const host = exists ? parseObject(readFileSync(from, "utf8")) : {};
  if (host === undefined) {
    warn(`${from} isn't a valid JSON object, so it wasn't copied`);
  }
  if (!exists && entry.only === undefined) return;
  const before = entry.only === undefined ? "" : read(entry.to);
  let merged = mergeJson(entry, host ?? {}, parseObject(before) ?? {});
  if (entry.to === CLAUDE_STATE) {
    const { state, skipped } = withoutSecretServers(merged);
    if (skipped.length > 0) {
      warn(
        `didn't copy these MCP servers, because their env or headers may have secrets in them: ${skipped.join(", ")}. Use \${VARIABLE} for the values instead.`,
      );
    }
    // Else Claude Code asks for a login on its first run, even with a token.
    const trusted = withTrust(state, folder);
    merged = signedIn ? { ...trusted, hasCompletedOnboarding: true } : trusted;
  }
  // Without the host's file, there is nothing to replace the container's with.
  if (host === undefined && entry.only === undefined) return;
  writeFileSync(to, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Puts what goes in the container in `dir`, each entry under its index. One that
 * is missing there is removed from the container.
 */
export function stageCopies(
  entries: readonly CopyEntry[],
  dir: string,
  options: StageOptions,
): void {
  for (const [index, entry] of entries.entries()) {
    const to = join(dir, String(index));
    try {
      if (entry.only !== undefined || entry.omit !== undefined) {
        stageJson(entry, to, options);
      } else {
        copyTree(hostPath(entry.from, options.env), to, []);
      }
    } catch (error) {
      rmSync(to, { recursive: true, force: true });
      const reason = error instanceof Error ? error.message : String(error);
      options.warn(`couldn't copy ${entry.from}: ${reason}`);
    }
  }
}

/**
 * Links each folder to its place in the volume. As with a volume, what the image
 * has there is only used while the volume's folder is empty. `mv` fails for a
 * folder that is a mount, so its content is left alone.
 */
const LINK = `set -e
store=$1
shift
for path; do
  kept=$store/$path
  link=$HOME/$path
  mkdir -p "$kept" "$(dirname "$link")"
  if [ "$(readlink "$link" 2>/dev/null)" = "$kept" ]; then continue; fi
  if [ -L "$link" ]; then
    rm "$link"
  elif [ -d "$link" ]; then
    mv "$link" "$link.weka-old"
    if [ -z "$(ls -A "$kept")" ]; then cp -Rp "$link.weka-old/." "$kept/"; fi
    rm -rf "$link.weka-old"
  elif [ -e "$link" ]; then
    echo "$link isn't a folder" >&2
    exit 1
  fi
  ln -s "$kept" "$link"
done`;

/** Moves each staged entry into place, and removes those that weren't staged. */
const APPLY = `set -e
stage=$1
shift
index=0
for path; do
  source=$stage/$index
  target=$HOME/$path
  index=$((index + 1))
  if [ ! -e "$source" ] || [ -d "$target" ]; then rm -rf "$target"; fi
  if [ -e "$source" ]; then
    mkdir -p "$(dirname "$target")"
    mv -f "$source" "$target"
  fi
done`;

/** Gives the volume to the user. Docker makes it as root. */
const OWN = `if [ "$(stat -c %u "$2")" != "\${1%%:*}" ]; then chown -R "$1" "$2"; fi`;

/** `~/a` as `a`, for the scripts. */
function relative(path: string): string {
  return path.slice("~/".length);
}

export interface SetUp {
  /** The container's id. */
  id: string;
  /** The user that the dev container's commands run as. */
  user: string;
  harnesses: ReadonlyMap<string, Harness>;
  /** Whether the environment signs Claude Code in. */
  signedIn: boolean;
  /** The worktree's folder in the container. */
  folder: string;
  cwd: string;
  warn: Warn;
}

/**
 * Runs a sh script in the container, and returns its output. The script is on
 * stdin: on Windows, a `docker` that is a .cmd file can't take line breaks.
 */
function runScript(
  { id, cwd }: Pick<SetUp, "id" | "cwd">,
  user: string,
  script: string,
  args: readonly string[] = [],
): string {
  const result = exec(
    "docker",
    ["exec", "-i", "-u", user, id, "sh", "-s", "--", ...args],
    { cwd, input: script },
  );
  if (!result.ok) {
    throw new Error(result.stderr || `exit code ${result.status}`);
  }
  return result.stdout;
}

function copyIn(setUp: SetUp, entries: readonly CopyEntry[], owner: string) {
  const { id, user, signedIn, folder, cwd, warn } = setUp;
  const local = mkdtempSync(join(tmpdir(), "weka-harness-"));
  const stage = `${PERSIST_DIR}/.weka-${randomBytes(6).toString("hex")}`;
  try {
    stageCopies(entries, local, {
      env: process.env,
      read: (path) =>
        runScript(setUp, user, 'cat "$HOME/$1" 2>/dev/null || true', [
          relative(path),
        ]),
      signedIn,
      folder,
      warn,
    });
    const copied = exec("docker", ["cp", local, `${id}:${stage}`], { cwd });
    if (!copied.ok) throw new Error(`docker cp failed: ${copied.stderr}`);
    runScript(setUp, "0", 'chown -R "$1" "$2"', [owner, stage]);
    const targets = entries.map((entry) => relative(entry.to));
    runScript(setUp, user, APPLY, [stage, ...targets]);
  } finally {
    rmSync(local, { recursive: true, force: true });
    exec("docker", ["exec", "-u", "0", id, "rm", "-rf", stage], { cwd });
  }
}

/** Sets up the harnesses' folders and settings in a running container. Problems only warn. */
export function setUpHarnesses(setUp: SetUp): void {
  const { user, harnesses, warn } = setUp;
  const all = [...harnesses.values()];
  const attempt = (what: string, step: () => void): void => {
    try {
      step();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      warn(`couldn't ${what} for the harnesses: ${reason}`);
    }
  };
  attempt("set up the container", () => {
    const owner = runScript(setUp, user, 'echo "$(id -u):$(id -g)"');
    runScript(setUp, "0", OWN, [owner, PERSIST_DIR]);
    const persist = [...new Set(all.flatMap((h) => h.persist))].map(relative);
    if (persist.length > 0) {
      attempt("keep folders", () => {
        runScript(setUp, user, LINK, [PERSIST_DIR, ...persist]);
      });
    }
    const entries = all.flatMap((h) => h.copy);
    if (entries.length > 0) {
      attempt("copy your settings", () => copyIn(setUp, entries, owner));
    }
  });
}

/** Whether someone logged in to Claude Code in one of the repository's containers. */
export function hasSavedLogin(id: string, cwd: string): boolean {
  const file = `${PERSIST_DIR}/.claude/${CREDENTIALS_FILE}`;
  return exec("docker", ["exec", "-u", "0", id, "test", "-s", file], { cwd })
    .ok;
}

/** Whether the container's user can run `program`. Misses those that only a login shell finds. */
export function hasProgram(
  setUp: Pick<SetUp, "id" | "user" | "cwd">,
  program: string,
): boolean {
  try {
    runScript(setUp, setUp.user, 'command -v "$1"', [program]);
    return true;
  } catch {
    return false;
  }
}
