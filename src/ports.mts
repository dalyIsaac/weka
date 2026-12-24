import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

/**
 * The host ports weka hands out. Stays clear of well-known ports, and ends
 * below Linux's default ephemeral range (32768-60999), so the kernel doesn't
 * hand these ports to outgoing connections there. Other systems use other ranges.
 */
const HOST_PORT_RANGE = { min: 20000, max: 32000 } as const;

export interface PortRange {
  min: number;
  max: number;
}

/** One reserved host port: which worktree of which repository it belongs to, and the name it has in `weka.json`. */
export interface PortEntry {
  repo: string;
  worktree: string;
  name: string;
  hostPort: number;
}

/** Identifies a worktree in the registry. `repo` is the primary clone's path, `worktree` the worktree's slug. */
export interface WorktreeKey {
  repo: string;
  worktree: string;
}

const registrySchema = z.object({
  version: z.literal(1),
  entries: z.array(
    z.object({
      repo: z.string(),
      worktree: z.string(),
      name: z.string(),
      hostPort: z.int().min(1).max(65535),
    }),
  ),
});

function sameWorktree(entry: PortEntry, key: WorktreeKey): boolean {
  return entry.repo === key.repo && entry.worktree === key.worktree;
}

/** The Node error code (such as `EEXIST`) carried by a thrown value, if it has one. */
function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

/**
 * Where a name would like to live: a stable starting point in the range. The
 * hash includes the repository's absolute path, so a given path always starts
 * at the same port, but the same clone at another path, or on another machine,
 * may start elsewhere.
 */
function preferredPort(
  key: WorktreeKey,
  name: string,
  range: PortRange,
): number {
  const hash = createHash("sha256")
    .update(`${key.repo}\0${key.worktree}\0${name}`)
    .digest();
  return range.min + (hash.readUInt32BE(0) % (range.max - range.min + 1));
}

export interface Allocation {
  /** The whole registry after the reservation. */
  entries: PortEntry[];
  /** The host port for each requested name. */
  ports: Record<string, number>;
}

/**
 * Reserves a host port for each of `names` for one worktree. A name the
 * worktree already holds keeps its port. A new name gets the first port, from
 * a stable starting point in the range, that no entry uses and that isn't in
 * `busy`. Names the worktree held but no longer asks for are dropped. Other
 * worktrees' entries are never changed.
 *
 * This is pure: finding out which ports are busy on the machine is the
 * caller's job (see reservePorts).
 */
export function allocatePorts(
  entries: readonly PortEntry[],
  key: WorktreeKey,
  names: readonly string[],
  busy: ReadonlySet<number> = new Set(),
  range: PortRange = HOST_PORT_RANGE,
): Allocation {
  const wanted = [...new Set(names)];
  const others = entries.filter((entry) => !sameWorktree(entry, key));
  const mine = new Map<string, number>();
  for (const entry of entries) {
    if (sameWorktree(entry, key) && wanted.includes(entry.name)) {
      mine.set(entry.name, entry.hostPort);
    }
  }

  const used = new Set<number>([
    ...others.map((entry) => entry.hostPort),
    ...mine.values(),
  ]);
  const size = range.max - range.min + 1;
  const allocate = (name: string): number => {
    const start = preferredPort(key, name, range);
    for (let step = 0; step < size; step++) {
      const candidate = range.min + ((start - range.min + step) % size);
      if (!used.has(candidate) && !busy.has(candidate)) {
        used.add(candidate);
        return candidate;
      }
    }
    throw new Error(
      `no free host port left between ${range.min} and ${range.max}`,
    );
  };

  const ports: Record<string, number> = {};
  const placed: PortEntry[] = [];
  for (const name of wanted) {
    const port = mine.get(name) ?? allocate(name);
    ports[name] = port;
    placed.push({ ...key, name, hostPort: port });
  }

  return { entries: [...others, ...placed], ports };
}

/** Drops every entry that belongs to the worktree. */
export function releaseEntries(
  entries: readonly PortEntry[],
  key: WorktreeKey,
): PortEntry[] {
  return entries.filter((entry) => !sameWorktree(entry, key));
}

/** Whether something on this machine is listening on the port, or the port can't be bound. */
export async function isPortFree(port: number): Promise<boolean> {
  // weka publishes on 127.0.0.1, but another program may listen on the wildcard
  // address. A bind to one doesn't always see a listener on the other, so check both.
  return (await canBind(port, "0.0.0.0")) && (await canBind(port, "127.0.0.1"));
}

async function canBind(port: number, host: string): Promise<boolean> {
  return await new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

/** The folder weka keeps per-user state in. `WEKA_STATE_DIR` overrides it. */
export function stateDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const override = env["WEKA_STATE_DIR"];
  if (override !== undefined && override !== "") return override;
  if (platform === "win32") {
    return join(env["LOCALAPPDATA"] ?? join(home, "AppData", "Local"), "weka");
  }
  const base = env["XDG_STATE_HOME"];
  return join(
    base !== undefined && base !== "" ? base : join(home, ".local", "state"),
    "weka",
  );
}

const LOCK_RETRY_MS = 25;
/** How long a caller waits for a lock. Longer than LOCK_STALE_MS, so a lock left by a dead process can be broken before anyone gives up. */
const LOCK_TIMEOUT_MS = 25_000;
/** A lock whose folder hasn't been refreshed for this long was left behind by a process that died. A live holder refreshes it every third of this. */
const LOCK_STALE_MS = 15_000;

/** The two filesystem calls the lock depends on. Tests override them to inject failures. */
export interface FsOps {
  mkdirSync: (path: string) => void;
  renameSync: (from: string, to: string) => void;
}

function resolveOps(overrides: Partial<FsOps> = {}): FsOps {
  return {
    mkdirSync: overrides.mkdirSync ?? mkdirSync,
    renameSync: overrides.renameSync ?? renameSync,
  };
}

export interface LockOptions {
  /** How old a lock folder must be before it counts as abandoned. Defaults to LOCK_STALE_MS. */
  staleMs?: number;
  /** How long to wait for the lock. Defaults to LOCK_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Replaces some filesystem calls, for tests. */
  ops?: Partial<FsOps>;
}

/**
 * Codes that mean "the lock folder is busy right now". EEXIST is a live or stale
 * holder. On Windows, EPERM, EACCES and EBUSY show up while another process is
 * deleting or renaming the folder. All of them mean: wait and try again.
 */
const RETRYABLE_LOCK_CODES: ReadonlySet<string> = new Set([
  "EEXIST",
  "EPERM",
  "EACCES",
  "EBUSY",
]);

const OWNER_FILE = "owner";

/** Whether the lock folder is older than staleMs. A folder that has already gone is not stale; other errors propagate. */
function isStale(lockDir: string, staleMs: number): boolean {
  try {
    return Date.now() - statSync(lockDir).mtimeMs > staleMs;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw error;
  }
}

/** The owner token in a lock folder, or undefined when there is none (or it can't be read). */
function readOwner(lockDir: string): string | undefined {
  try {
    return readFileSync(join(lockDir, OWNER_FILE), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Breaks a lock that looked stale. The folder is moved aside with a rename,
 * which is atomic: if another process already moved or removed it, the rename
 * fails and the caller simply retries. Once moved, the folder is only deleted
 * if it still carries `observedOwner` and is still stale. Otherwise it was a
 * live lock someone else had just taken, so it is put back.
 */
export function breakStaleLock(
  lockDir: string,
  observedOwner: string | undefined,
  staleMs: number = LOCK_STALE_MS,
  overrides: Partial<FsOps> = {},
): void {
  const ops = resolveOps(overrides);
  const parked = `${lockDir}.stale-${randomUUID()}`;
  try {
    ops.renameSync(lockDir, parked);
  } catch {
    // Already moved or removed by someone else (ENOENT), or a Windows
    // EPERM/EACCES/EBUSY while it is being deleted. Either way nothing is
    // deleted here; the caller retries.
    return;
  }
  if (readOwner(parked) === observedOwner && isStale(parked, staleMs)) {
    try {
      rmSync(parked, { recursive: true, force: true });
    } catch {
      // Left behind in the state folder; harmless, and the lock itself is free.
    }
    return;
  }
  try {
    ops.renameSync(parked, lockDir);
  } catch {
    // Someone has taken the lock again; this copy of the live lock can't go back.
    // Known residual race: if this put-back fails because a third process took
    // the lock in the meantime, two holders can briefly overlap. It needs a stale
    // lock plus three racers, and is accepted rather than fixed with more locking.
    try {
      rmSync(parked, { recursive: true, force: true });
    } catch {
      // Nothing more to do.
    }
  }
}

/** Creates the lock folder and records our token in it. Returns the token. Waits and retries until the deadline. */
async function acquireLock(
  lockDir: string,
  deadline: number,
  staleMs: number,
  ops: FsOps,
): Promise<string> {
  const token = randomUUID();
  try {
    ops.mkdirSync(lockDir);
  } catch (error) {
    const code = errnoCode(error);
    if (code === undefined || !RETRYABLE_LOCK_CODES.has(code)) throw error;
    if (code === "EEXIST" && isStale(lockDir, staleMs)) {
      breakStaleLock(lockDir, readOwner(lockDir), staleMs, ops);
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for the lock ${lockDir}; if no other weka is running, delete that folder`,
        { cause: error },
      );
    }
    await sleep(LOCK_RETRY_MS);
    return acquireLock(lockDir, deadline, staleMs, ops);
  }
  try {
    writeFileSync(join(lockDir, OWNER_FILE), token);
  } catch (error) {
    rmSync(lockDir, { recursive: true, force: true });
    throw error;
  }
  return token;
}

/** Removes the lock folder, but only while it still carries our token. Best effort: never throws. */
function releaseLock(lockDir: string, token: string): void {
  try {
    if (readFileSync(join(lockDir, OWNER_FILE), "utf8") !== token) return;
    rmSync(lockDir, { recursive: true, force: true });
  } catch {
    // Already gone, or not ours to remove any more; nothing to do.
  }
}

/** Keeps a held lock's folder fresh, so only a holder that has stopped running looks stale. Errors are swallowed: a lost folder is handled at release. */
function startHeartbeat(lockDir: string, staleMs: number): NodeJS.Timeout {
  const timer = setInterval(() => {
    const now = new Date();
    try {
      utimesSync(lockDir, now, now);
    } catch {
      // Gone or taken over by someone else; nothing to refresh.
    }
  }, staleMs / 3);
  timer.unref();
  return timer;
}

/**
 * Removes `<lockDir>.stale-*` folders left behind by breakStaleLock (for
 * instance when its process died mid-break) once they are older than staleMs.
 * Best effort: any error is swallowed, and a fresh one is left alone.
 */
function sweepLeftovers(lockDir: string, staleMs: number): void {
  const dir = dirname(lockDir);
  const prefix = `${basename(lockDir)}.stale-`;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      const path = join(dir, name);
      try {
        if (Date.now() - statSync(path).mtimeMs > staleMs) {
          rmSync(path, { recursive: true, force: true });
        }
      } catch {
        // Gone, or in use by a break in progress; leave it.
      }
    }
  } catch {
    // The folder can't be listed; nothing to sweep.
  }
}

/** Runs `fn` while holding a lock that no other weka process can hold. The lock is a folder, so creating it is atomic on every platform. While `fn` runs, a heartbeat keeps the lock from looking stale. */
export async function withLock<T>(
  lockDir: string,
  fn: () => Promise<T>,
  options: LockOptions = {},
): Promise<T> {
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const ops = resolveOps(options.ops);
  mkdirSync(dirname(lockDir), { recursive: true });
  sweepLeftovers(lockDir, staleMs);
  const token = await acquireLock(
    lockDir,
    Date.now() + timeoutMs,
    staleMs,
    ops,
  );
  const heartbeat = startHeartbeat(lockDir, staleMs);
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    releaseLock(lockDir, token);
  }
}

export function registryPath(dir: string = stateDir()): string {
  return join(dir, "ports.json");
}

/** The first host port or (repo, worktree, name) entry that appears twice in a registry, described for an error message. */
function duplicateIn(entries: readonly PortEntry[]): string | undefined {
  const ports = new Set<number>();
  const ids = new Set<string>();
  for (const entry of entries) {
    if (ports.has(entry.hostPort)) {
      return `duplicate host port ${entry.hostPort}`;
    }
    ports.add(entry.hostPort);
    const id = JSON.stringify([entry.repo, entry.worktree, entry.name]);
    if (ids.has(id)) {
      return `duplicate entry for ${entry.repo}, ${entry.worktree}, ${entry.name}`;
    }
    ids.add(id);
  }
  return undefined;
}

export function readRegistry(path: string): PortEntry[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return [];
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new Error(`${path} isn't valid JSON; delete it to start again`, {
      cause,
    });
  }
  const result = registrySchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `${path} isn't a weka port registry; delete it to start again`,
    );
  }
  const duplicate = duplicateIn(result.data.entries);
  if (duplicate !== undefined) {
    throw new Error(
      `${path} isn't a valid weka port registry (${duplicate}); delete it to start again`,
    );
  }
  return result.data.entries;
}

/** Saves the registry atomically: written to a temp file, fsynced, then renamed over the old one. */
export function writeRegistry(
  path: string,
  entries: readonly PortEntry[],
): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  const text = `${JSON.stringify({ version: 1, entries }, null, 2)}\n`;
  try {
    const fd = openSync(temp, "w");
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export interface RegistryOptions {
  /** The state folder. Defaults to stateDir(). */
  dir?: string;
  /** Reports whether a host port can be bound. Defaults to isPortFree. */
  isFree?: (port: number) => Promise<boolean>;
  range?: PortRange;
  /**
   * Also check the ports the worktree already holds, and replace any that
   * isn't free. For when its container isn't running, so something else must
   * be listening. Defaults to false.
   */
  recheckHeld?: boolean;
}

/**
 * Reserves host ports for a worktree, under a lock, and saves them. A port
 * the worktree already holds is kept even if something is listening on it,
 * because that something is usually the worktree's own container, unless
 * `recheckHeld` is set: then such a port is given up and a different, free one
 * takes its place. New ports are only handed out when nothing on the machine is
 * using them. Throws, leaving the registry unchanged, when no port is left.
 */
export async function reservePorts(
  key: WorktreeKey,
  containerPorts: Readonly<Record<string, number>>,
  options: RegistryOptions = {},
): Promise<Record<string, number>> {
  const dir = options.dir ?? stateDir();
  const isFree = options.isFree ?? isPortFree;
  const path = registryPath(dir);
  return await withLock(join(dir, "ports.lock"), async () => {
    const entries = readRegistry(path);
    // The ports this worktree holds for names it still asks for. Only these may skip the isFree check.
    const kept = new Map(
      entries
        .filter(
          (entry) =>
            sameWorktree(entry, key) &&
            Object.hasOwn(containerPorts, entry.name),
        )
        .map((entry) => [entry.name, entry.hostPort]),
    );
    /** Ports that can't be handed out. It starts with the held ones given up here. */
    const unavailable = new Set<number>();
    if (options.recheckHeld) {
      await Promise.all(
        [...kept].map(async ([name, port]) => {
          if (await isFree(port)) return;
          kept.delete(name);
          unavailable.add(port);
        }),
      );
    }
    // A port that is given up must leave the worktree's entries, or allocatePorts would keep it.
    const current = entries.filter(
      (entry) => !sameWorktree(entry, key) || !unavailable.has(entry.hostPort),
    );
    const settle = async (
      busy: Set<number>,
    ): Promise<Record<string, number>> => {
      const allocation = allocatePorts(
        current,
        key,
        Object.keys(containerPorts),
        busy,
        options.range,
      );
      const candidates = Object.entries(allocation.ports)
        .filter(([name, port]) => kept.get(name) !== port)
        .map(([, port]) => port);
      const free = await Promise.all(candidates.map((port) => isFree(port)));
      const taken = candidates.filter((_, index) => !free[index]);
      if (taken.length === 0) {
        writeRegistry(path, allocation.entries);
        return allocation.ports;
      }
      for (const port of taken) busy.add(port);
      return settle(busy);
    };
    return settle(unavailable);
  });
}

/**
 * Releases every host port a worktree holds, for when the worktree is removed
 * (`weka rm` and `weka prune`). Does nothing when it holds none.
 */
export async function releasePorts(
  key: WorktreeKey,
  options: Pick<RegistryOptions, "dir"> = {},
): Promise<void> {
  const dir = options.dir ?? stateDir();
  const path = registryPath(dir);
  await withLock(join(dir, "ports.lock"), async () => {
    const entries = readRegistry(path);
    const remaining = releaseEntries(entries, key);
    if (remaining.length !== entries.length) writeRegistry(path, remaining);
  });
}

/**
 * The host ports a worktree holds, by name. Empty when it holds none. Reads the
 * registry without taking the lock, so it can run while a reservation is in
 * progress and see the registry as it was before that reservation. Synchronous.
 */
export function heldPorts(
  key: WorktreeKey,
  options: Pick<RegistryOptions, "dir"> = {},
): Record<string, number> {
  const entries = readRegistry(registryPath(options.dir ?? stateDir()));
  return Object.fromEntries(
    entries
      .filter((entry) => sameWorktree(entry, key))
      .map((entry) => [entry.name, entry.hostPort]),
  );
}
