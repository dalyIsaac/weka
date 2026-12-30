import { chmodSync, existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { z } from "zod";

import { makeTempDir, removeDir, writeText } from "../e2e/helpers.mts";

const CallSchema: z.ZodType<FakeCall> = z.object({
  tool: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  project: z.string().optional(),
  claudeToken: z.boolean().optional(),
});

const ResourceSchema = z.object({ labels: z.record(z.string(), z.string()) });

const StateSchema: z.ZodType<FakeState> = z.object({
  containers: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      labels: z.record(z.string(), z.string()),
      running: z.boolean(),
      image: z.string(),
      ports: z.array(z.number()),
      config: z.record(z.string(), z.unknown()),
      mounts: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      lifecycleEnv: z.record(z.string(), z.string()).optional(),
    }),
  ),
  volumes: z.record(z.string(), ResourceSchema).default({}),
  networks: z.record(z.string(), ResourceSchema).default({}),
  images: z.record(
    z.string(),
    z.object({
      id: z.string(),
      layers: z.array(z.string()),
      config: z.record(z.string(), z.unknown()),
    }),
  ),
});

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "fake-docker-cli.mjs",
);

export interface FakeCall {
  tool: string;
  args: string[];
  cwd: string;
  /** COMPOSE_PROJECT_NAME. Only for `code`. */
  project?: string | undefined;
  /** Whether it got a CLAUDE_CODE_OAUTH_TOKEN. Only for `code`. */
  claudeToken?: boolean | undefined;
}

export interface FakeContainer {
  id: string;
  name: string;
  labels: Record<string, string>;
  running: boolean;
  /** The image reference, or "" when the config names none. */
  image: string;
  /** The published host ports, from appPort or the Compose files. */
  ports: number[];
  /** devcontainer.json as it was when the container was created. */
  config: Record<string, unknown>;
  /** The names of the volumes it mounts. Only for a Compose service. */
  mounts?: string[] | undefined;
  /** What containerEnv gave when it was created. */
  env?: Record<string, string> | undefined;
  /** What the last `devcontainer up` gave the lifecycle commands. */
  lifecycleEnv?: Record<string, string> | undefined;
}

export interface FakeResource {
  labels: Record<string, string>;
}

export interface FakeImage {
  /** New on every build. A pull keeps it while the layers stay the same. */
  id: string;
  layers: string[];
  config: Record<string, unknown>;
}

export interface FakeState {
  containers: FakeContainer[];
  /** Keyed by the reference each image was pulled or built as. */
  images: Record<string, FakeImage>;
  /** Keyed by name. */
  volumes: Record<string, FakeResource>;
  networks: Record<string, FakeResource>;
}

export interface FakeDocker {
  /** Holds the `docker`, `devcontainer`, `code` and `gh` launchers. Put it first on PATH. */
  binDir: string;
  /** Holds calls.jsonl and state.json. */
  dataDir: string;
  /**
   * A copy of base with binDir first on PATH, and WEKA_FAKE_DOCKER_DIR and
   * WEKA_DEVCONTAINER_CLI set.
   * Any WEKA_FAKE_* keys in base are removed first, then `overrides` is added.
   */
  env(
    base?: NodeJS.ProcessEnv,
    overrides?: Record<string, string>,
  ): NodeJS.ProcessEnv;
  /** Every recorded invocation, oldest first. */
  calls(): FakeCall[];
  /** The containers and images as the fake daemon currently sees them. */
  state(): FakeState;
  /** Deletes binDir and dataDir. */
  remove(): void;
}

/** Writes a launcher called `tool` for the fake CLI into binDir. */
function writeLauncher(binDir: string, tool: string): void {
  if (process.platform === "win32") {
    writeText(
      join(binDir, `${tool}.cmd`),
      `@"${process.execPath}" "${SCRIPT}" ${tool} %*\r\n`,
    );
  } else {
    const file = join(binDir, tool);
    writeText(
      file,
      `#!/bin/sh\nexec "${process.execPath}" "${SCRIPT}" ${tool} "$@"\n`,
    );
    chmodSync(file, 0o755);
  }
}

/**
 * A fake `docker`, `devcontainer`, `code` and `gh` for the end-to-end tests. Each call is
 * recorded, and containers persist between calls in dataDir. Remove it with
 * remove() when the test finishes.
 */
export function makeFakeDocker(): FakeDocker {
  const binDir = makeTempDir("weka-fake-bin-");
  const dataDir = makeTempDir("weka-fake-data-");
  writeLauncher(binDir, "docker");
  writeLauncher(binDir, "devcontainer");
  // Always there, so that no test opens the developer's VS Code.
  writeLauncher(binDir, "code");
  // Nor reads the developer's GitHub login.
  writeLauncher(binDir, "gh");
  // weka runs its own copy of the dev container CLI, so it is pointed at this one.
  const cli = join(binDir, "devcontainer.mjs");
  writeText(
    cli,
    `process.argv.splice(2, 0, "devcontainer");\nawait import(${JSON.stringify(pathToFileURL(SCRIPT).href)});\n`,
  );

  return {
    binDir,
    dataDir,
    env(base = process.env, overrides = {}) {
      const env: NodeJS.ProcessEnv = { ...base };
      // A developer's exported WEKA_FAKE_* must not change test outcomes.
      for (const key of Object.keys(env)) {
        if (key.startsWith("WEKA_FAKE_")) delete env[key];
      }
      // Else `weka code` on a developer's WSL would ask for Windows paths.
      delete env.WSL_DISTRO_NAME;
      // It changes the variable that devcontainer.json names for Claude's token.
      delete env.WEKA_CLAUDE_CODE_OAUTH_TOKEN;
      Object.assign(env, overrides);
      // Windows may spell the variable "Path"; drop every casing before setting PATH.
      const rest: string[] = [];
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() !== "PATH") continue;
        if (env[key]) rest.push(env[key]);
        delete env[key];
      }
      env.PATH = [binDir, ...rest].join(delimiter);
      env.WEKA_FAKE_DOCKER_DIR = dataDir;
      env.WEKA_DEVCONTAINER_CLI = cli;
      return env;
    },
    calls() {
      const path = join(dataDir, "calls.jsonl");
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => CallSchema.parse(JSON.parse(line)));
    },
    state() {
      const path = join(dataDir, "state.json");
      if (!existsSync(path)) {
        return { containers: [], images: {}, volumes: {}, networks: {} };
      }
      return StateSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    },
    remove() {
      removeDir(binDir);
      removeDir(dataDir);
    },
  };
}
