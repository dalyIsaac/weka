import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  parse,
  printParseErrorCode,
  visit,
  type ParseError,
} from "jsonc-parser";
import { z } from "zod";

import { harnessesSchema } from "./harnesses.mts";
import { networkSchema } from "./network.mts";
import { SEMVER_PATTERN, isOlderThan, parseVersion } from "./version.mts";

export const CONFIG_FILE = "weka.json";

/** Where the schema copy lives, relative to the folder containing weka.json. */
export const LOCAL_SCHEMA_DIR = ".weka";
export const LOCAL_SCHEMA_PATH = `${LOCAL_SCHEMA_DIR}/schema.json`;

const PORTS_MESSAGE =
  "weka manages ports; declare them in the top-level 'ports' section";

const NAME_MESSAGE =
  "weka names each worktree's container, so 'name' can't be set";
const LABEL_MESSAGE =
  "weka sets the weka.repo, weka.worktree and weka.config labels itself";
const PORT_ENV_MESSAGE =
  "weka sets WEKA_PORT_<NAME> and WEKA_HOST_PORT_<NAME> from the top-level 'ports' section";

const MARKER_ENV_MESSAGE = "weka sets WEKA_DEVCONTAINER itself";

/** devcontainer.json properties weka owns or doesn't support. Also removed from the schema. */
export const UNSUPPORTED_DEVCONTAINER_PROPERTIES: Readonly<
  Record<string, string>
> = {
  features: "dev container features aren't supported",
  overrideFeatureInstallOrder: "dev container features aren't supported",
  forwardPorts: PORTS_MESSAGE,
  portsAttributes: PORTS_MESSAGE,
  otherPortsAttributes: PORTS_MESSAGE,
  appPort: PORTS_MESSAGE,
  name: NAME_MESSAGE,
  workspaceMount:
    "weka mounts each worktree (and the git directory it needs), so 'workspaceMount' can't be set",
};

/**
 * runArgs tokens that set something weka owns: the container name, the published
 * ports, weka's own labels and weka's port variables. Each token is tested
 * alone, so a value token after a separate flag (`--label weka.repo`, `-e
 * WEKA_PORT_WEB=1`) is caught on its own. The JSON Schema rejects the same
 * tokens (see src/schema.mts), so both checks agree.
 */
export const OWNED_RUN_ARGS: ReadonlyArray<{
  patterns: readonly RegExp[];
  message: string;
}> = [
  { patterns: [/^--name(=|$)/], message: NAME_MESSAGE },
  {
    // -d, -i and -t are boolean short flags, so the first other letter starts a value.
    patterns: [/^(-p|--publish)(=|$)/, /^-[dit]*[pP]/, /^--publish-all$/],
    message: PORTS_MESSAGE,
  },
  {
    patterns: [/^((-l|--label)=?)?weka\.(repo|worktree|config)(=|$)/],
    message: LABEL_MESSAGE,
  },
  {
    patterns: [/^((-e|--env)=?)?WEKA_(HOST_)?PORT_/],
    message: PORT_ENV_MESSAGE,
  },
  {
    patterns: [/^((-e|--env)=?)?WEKA_DEVCONTAINER(=|$)/],
    message: MARKER_ENV_MESSAGE,
  },
];

/** containerEnv keys that weka sets. The JSON Schema rejects the same keys. */
export const OWNED_ENV_PATTERN = /^WEKA_((HOST_)?PORT_|DEVCONTAINER$)/;

/** A problem with one field of a devcontainer section, located at `path` within it. */
export interface OwnedFieldProblem {
  path: (string | number)[];
  message: string;
}

/**
 * The problems weka finds in a devcontainer section's own runArgs and
 * containerEnv: one per conflicting runArgs token or containerEnv key, at its
 * path. A runArgs or containerEnv of the wrong shape isn't checked here; the
 * dev container CLI validates those.
 */
export function ownedFieldProblems(
  devcontainer: Readonly<Record<string, unknown>>,
): OwnedFieldProblem[] {
  const problems: OwnedFieldProblem[] = [];
  const runArgs: unknown = devcontainer["runArgs"];
  if (Array.isArray(runArgs)) {
    runArgs.forEach((arg: unknown, index) => {
      if (typeof arg !== "string") return;
      const owned = OWNED_RUN_ARGS.find(({ patterns }) =>
        patterns.some((pattern) => pattern.test(arg)),
      );
      if (owned !== undefined) {
        problems.push({ path: ["runArgs", index], message: owned.message });
      }
    });
  }
  const env: unknown = devcontainer["containerEnv"];
  if (typeof env === "object" && env !== null && !Array.isArray(env)) {
    for (const key of Object.keys(env)) {
      if (OWNED_ENV_PATTERN.test(key)) {
        problems.push({
          path: ["containerEnv", key],
          message:
            key === "WEKA_DEVCONTAINER" ? MARKER_ENV_MESSAGE : PORT_ENV_MESSAGE,
        });
      }
    }
  }
  return problems;
}

/**
 * Only rejects the properties weka owns or doesn't support. The rest of the
 * section is deliberately not validated here: weka passes it to the dev
 * container CLI, which validates it. The embedded JSON Schema is stricter (it
 * is the official devcontainer schema), so editors may flag more than weka does.
 */
function checkDevcontainer(
  devcontainer: Record<string, unknown>,
  ctx: z.RefinementCtx,
): void {
  for (const [key, message] of Object.entries(
    UNSUPPORTED_DEVCONTAINER_PROPERTIES,
  )) {
    if (key in devcontainer) {
      ctx.addIssue({ code: "custom", path: [key], message });
    }
  }
  for (const problem of ownedFieldProblems(devcontainer)) {
    ctx.addIssue({
      code: "custom",
      path: problem.path,
      message: problem.message,
    });
  }
}

/**
 * The environment variable suffix for a port name: "web-app" becomes WEB_APP,
 * giving WEKA_PORT_WEB_APP (container port) and WEKA_HOST_PORT_WEB_APP (host
 * port) inside the container. Names are lowercase kebab-case, so this is
 * one-to-one.
 */
export function portEnvName(name: string): string {
  return name.replaceAll("-", "_").toUpperCase();
}

const PORT_NAME_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

function checkPorts(ports: Record<string, number>, ctx: z.RefinementCtx): void {
  const seen = new Map<number, string>();
  for (const [name, port] of Object.entries(ports)) {
    const other = seen.get(port);
    if (other !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: [name],
        message: `port ${port} is already named '${other}'`,
      });
    } else {
      seen.set(port, name);
    }
  }
}

/**
 * The part of a branch name rule that a regular expression can state, so the
 * JSON Schema can state it too. It rejects an empty name, whitespace, `~ ^ : ? * [ \`,
 * `..`, `@{`, `HEAD`, a leading `-` or `/`, a trailing `/` or `.`, `//`, a
 * component that starts with `.` or ends with `.lock`. Control characters are
 * checked by hasControlCharacter, because a regular expression can't name them
 * without tripping the linter.
 */
const BRANCH_NAME_PATTERN =
  /^(?!-)(?!\/)(?!\.)(?!HEAD$)(?!.*\s)(?!.*(\.\.|@\{|\/\/|\/\.|\.lock(\/|$)))(?!.*[~^:?*[\\])(?!.*[/.]$).+$/;

/** Whether `name` has a control character (U+0000 to U+001F, or U+007F), which git rejects in branch names. */
function hasControlCharacter(name: string): boolean {
  for (const character of name) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Names that every shell accepts, without those that weka sets (see OWNED_ENV_PATTERN and gitConfigEnv). */
const ENV_NAME_PATTERN =
  /^(?!WEKA_((HOST_)?PORT_|DEVCONTAINER$)|GIT_CONFIG_(COUNT$|KEY_|VALUE_))[A-Za-z_][A-Za-z0-9_]*$/;

const envLifetime = z
  .enum(["container", "session", "setup"])
  .optional()
  .describe(
    "Who can see the variable. container (the default): everything in the container, which weka up recreates when the variable changes. session: weka shell, weka exec, VS Code's terminals and the lifecycle commands, read again each time. setup: only the lifecycle commands, such as postCreateCommand.",
  );

/** weka passes values on as they are, but the dev container CLI would replace `${...}`. */
const envValue = z
  .string()
  .regex(/^(?![\s\S]*\$\{)/, "can't contain '${'")
  .describe(
    "The value, or the default when the host variable isn't set. It is committed with weka.json, so don't put a secret here.",
  );

const envVariable = z.union(
  [
    z.strictObject({
      fromHost: z
        .string()
        .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
        .describe(
          "The environment variable on the host to read the value from.",
        ),
      value: envValue.optional(),
      lifetime: envLifetime,
    }),
    z.strictObject({ value: envValue, lifetime: envLifetime }),
  ],
  {
    error:
      "needs 'fromHost' (a variable name), 'value' (a string without '${') or both, and can have 'lifetime' (container, session or setup)",
  },
);

/** The ID of a user or group other than root. */
const containerId = z.int().min(1).max(65535).optional();

/**
 * What a custom CLI can be called. The name goes into shell scripts, so it can't
 * have characters that a shell acts on. A command `node` would run itself.
 */
export const CLI_NAME_PATTERN = /^(?!(weka|node)$)[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A relative path, with forward slashes, that stays in the repository. */
const CLI_PATH_PATTERN = /^(?!\/)(?!(.*\/)?\.\.(\/|$))(?!.*\\).+$/;

/**
 * The shape of weka.json, and the single source of truth for both the
 * validator and the published JSON Schema (see src/schema.mts).
 */
export const configSchema = z.strictObject({
  $schema: z
    .string()
    .optional()
    .describe("The JSON Schema for this file, for editor validation."),
  minimumVersion: z
    .string()
    .regex(new RegExp(SEMVER_PATTERN))
    .describe(
      "The oldest weka version that may run in this repository, as semver (for example 0.2.0).",
    ),
  worktreesFolder: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The folder that holds this repository's worktrees, relative to the repository root.",
    ),
  defaultBranch: z
    .string()
    .regex(BRANCH_NAME_PATTERN, "isn't a valid git branch name")
    .refine(
      (name) => !hasControlCharacter(name),
      "isn't a valid git branch name",
    )
    .optional()
    .describe(
      "The branch that new worktrees start from, and that prune and the merged checks compare with. It must exist locally or on origin. Defaults to origin/HEAD, then init.defaultBranch, main, master, or the current branch.",
    ),
  updateCheck: z
    .strictObject({
      intervalMinutes: z
        .int()
        .min(1)
        .describe("The minimum number of minutes between checks."),
    })
    .optional()
    .describe(
      "How often weka commands check that the primary clone is up to date with its remote. Defaults to once every 1440 minutes (24 hours).",
    ),
  ports: z
    .record(
      z
        .string()
        .regex(
          PORT_NAME_PATTERN,
          "use lowercase letters, digits and hyphens, starting with a letter",
        ),
      z.int().min(1).max(65535),
    )
    .superRefine(checkPorts)
    .optional()
    .describe(
      "Named ports the dev container listens on, as name: container port. weka reserves a different host port for each one per worktree, and sets WEKA_PORT_<NAME> and WEKA_HOST_PORT_<NAME> inside the container.",
    ),
  harnesses: harnessesSchema,
  network: networkSchema,
  podman: z
    .strictObject({
      uid: containerId.describe(
        "The ID of the dev container's user in the image. Defaults to 1000.",
      ),
      gid: containerId.describe(
        "The ID of that user's group. Defaults to the same as uid.",
      ),
    })
    .optional()
    .describe(
      "The dev container's user, for Podman on Windows, where weka makes that user the owner of the worktree's files. Set it when the user's ID isn't 1000.",
    ),
  env: z
    .record(
      z
        .string()
        .regex(
          ENV_NAME_PATTERN,
          "use letters, digits and underscores, and none of the names that weka sets: WEKA_DEVCONTAINER, WEKA_PORT_*, WEKA_HOST_PORT_*, GIT_CONFIG_COUNT, GIT_CONFIG_KEY_* and GIT_CONFIG_VALUE_*",
        ),
      envVariable,
    )
    .optional()
    .describe(
      "Environment variables for the dev container, by their name in it. Only these are forwarded from the host.",
    ),
  cli: z
    .record(
      z
        .string()
        .regex(
          CLI_NAME_PATTERN,
          "use letters, digits, dots, hyphens and underscores, starting with a letter or a digit, and not weka or node",
        ),
      z
        .string()
        .regex(
          CLI_PATH_PATTERN,
          "use a path in the repository, relative to its root, with forward slashes",
        ),
    )
    .optional()
    .describe(
      "Commands of your own for the dev container, as name: the Node.js file that it runs, relative to the repository root. weka up puts them on the container's PATH.",
    ),
  // Validated only for unsupported keys (see checkDevcontainer); the dev
  // container CLI validates the rest. The JSON Schema embeds the full
  // devcontainer schema, so it is intentionally stricter than this validator.
  devcontainer: z
    .record(z.string(), z.unknown())
    .superRefine(checkDevcontainer)
    .optional()
    .describe(
      "A devcontainer.json object. weka generates each worktree's .devcontainer/devcontainer.json from it.",
    ),
});

export type Config = z.infer<typeof configSchema>;

export type ParseResult =
  | { ok: true; config: Config }
  | { ok: false; errors: string[] };

/**
 * The issues that say most about a value that fits no option of a union: those
 * of the option whose own type matched, so that only something inside is wrong.
 */
function explain(issue: z.core.$ZodIssue): z.core.$ZodIssue[] {
  if (issue.code !== "invalid_union") return [issue];
  const inner = issue.errors.find(
    (option) =>
      option.length > 0 &&
      option.every(
        ({ code, path }) => code !== "invalid_type" || path.length > 0,
      ),
  );
  if (inner === undefined) return [issue];
  return inner.flatMap((nested) =>
    explain({ ...nested, path: [...issue.path, ...nested.path] }),
  );
}

export function parseConfigValue(value: unknown): ParseResult {
  const result = configSchema.safeParse(value);
  if (result.success) return { ok: true, config: result.data };
  return {
    ok: false,
    errors: result.error.issues.flatMap(explain).map((issue) => {
      const path = issue.path.join(".");
      // The reason a key is wrong is one level down.
      const message =
        issue.code === "invalid_key"
          ? (issue.issues[0]?.message ?? issue.message)
          : issue.message;
      return path === "" ? message : `${path}: ${message}`;
    }),
  };
}

/** Removes a leading byte order mark, which some Windows editors add. */
export function stripBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

/** jsonc-parser silently drops '__proto__' keys, so look for them separately. */
function hasProtoKey(text: string): boolean {
  let found = false;
  visit(
    text,
    {
      onObjectProperty: (property) => {
        if (property === "__proto__") found = true;
      },
    },
    { allowTrailingComma: true },
  );
  return found;
}

export function parseConfigText(text: string): ParseResult {
  const syntaxErrors: ParseError[] = [];
  const source = stripBom(text);
  const value: unknown = parse(source, syntaxErrors, {
    allowTrailingComma: true,
  });
  if (syntaxErrors.length > 0) {
    return {
      ok: false,
      errors: syntaxErrors.map(
        (error) =>
          `invalid JSON at offset ${error.offset}: ${printParseErrorCode(error.error)}`,
      ),
    };
  }
  if (hasProtoKey(source)) {
    return { ok: false, errors: ["'__proto__' isn't allowed as a key"] };
  }
  return parseConfigValue(value);
}

/**
 * Finds the nearest weka.json at or above `from`, without leaving the git
 * repository (or worktree). Outside a repository it only looks in `from`.
 */
export function findConfigFile(from: string): string | undefined {
  const start = resolve(from);
  const stop = findRepoRoot(start) ?? start;
  let dir = start;
  for (;;) {
    const candidate = join(dir, CONFIG_FILE);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (dir === stop || parent === dir) return undefined;
    dir = parent;
  }
}

/** Finds the root of the git repository or worktree containing `from`. */
export function findRepoRoot(from: string): string | undefined {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export interface LoadedConfig {
  file: string;
  root: string;
  config: Config;
}

export type LoadResult =
  | { status: "none" }
  | { status: "invalid"; file: string; errors: string[] }
  | { status: "outdated"; file: string; minimumVersion: string }
  | ({ status: "ok" } & LoadedConfig);

/** Reads only `minimumVersion`, so an older weka can tell a newer config needs an upgrade. */
function readMinimumVersion(text: string): string | undefined {
  const value: unknown = parse(stripBom(text), [], {
    allowTrailingComma: true,
  });
  if (typeof value !== "object" || value === null) return undefined;
  const minimum: unknown = Reflect.get(value, "minimumVersion");
  return typeof minimum === "string" && parseVersion(minimum) !== undefined
    ? minimum
    : undefined;
}

/**
 * Loads the nearest weka.json. With `wekaVersion`, the minimum version is
 * checked first, before the rest of the file is validated, so a config written
 * for a newer weka reports the upgrade rather than errors about keys this
 * version doesn't know.
 */
export function loadConfig(from: string, wekaVersion?: string): LoadResult {
  const file = findConfigFile(from);
  if (file === undefined) return { status: "none" };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      status: "invalid",
      file,
      errors: [`can't read the file: ${reason}`],
    };
  }
  if (wekaVersion !== undefined) {
    const minimum = readMinimumVersion(text);
    if (minimum !== undefined && isOlderThan(wekaVersion, minimum)) {
      return { status: "outdated", file, minimumVersion: minimum };
    }
  }
  const parsed = parseConfigText(text);
  if (!parsed.ok) return { status: "invalid", file, errors: parsed.errors };
  return { status: "ok", file, root: dirname(file), config: parsed.config };
}

export const UPGRADE_COMMAND = "npm install --global @dalyisaac/weka@latest";

/** The message shown when this weka is older than a weka.json requires. */
/** Why the config can't be used, or undefined when it is fine or missing. */
export function configProblem(
  loaded: LoadResult,
  wekaVersion: string,
): string | undefined {
  if (loaded.status === "outdated") {
    return outdatedMessage(wekaVersion, loaded.file, loaded.minimumVersion);
  }
  if (loaded.status === "invalid") {
    return `weka: ${loaded.file} is invalid:\n${loaded.errors.map((e) => `  ${e}`).join("\n")}\n`;
  }
  return undefined;
}

export function outdatedMessage(
  wekaVersion: string,
  file: string,
  minimumVersion: string,
): string {
  return (
    `weka ${wekaVersion} is older than ${minimumVersion}, the minimum version required by ${file}.\n` +
    `Upgrade with: ${UPGRADE_COMMAND}\n`
  );
}
