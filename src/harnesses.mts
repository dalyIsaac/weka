import { z } from "zod";

import { envVariable, substituteVariables } from "./variables.mts";

import type { DeclaredVariable } from "./env.mts";

/**
 * Weka's own command names and aliases, which a harness can't have. A list of
 * its own, because src/commands.mts depends on the config. A test keeps it equal
 * to the commands.
 */
export const RESERVED_NAMES: readonly string[] = [
  "init",
  "new",
  "up",
  "down",
  "shell",
  "exec",
  "code",
  "env",
  "rm",
  "remove",
  "prune",
  "cd",
  "path",
  "ls",
  "list",
  "about",
  "setup",
  "completion",
];

const NAME = "[a-z][a-z0-9]*(-[a-z0-9]+)*";
const NAME_PATTERN = new RegExp(`^${NAME}$`);

/** The harness names that weka.json accepts, for the JSON Schema. */
export const HARNESS_NAME_PATTERN = new RegExp(
  `^(?!(${RESERVED_NAMES.join("|")})$)${NAME}$`,
);

const homePath = z
  .string()
  .regex(
    /^~(\/(?!\.{1,2}(\/|$))[^/\\]+)+$/,
    "must be a path in the home folder, such as ~/.config/tool, without '..'",
  );

const command = z
  .array(z.string().min(1))
  .min(1)
  .describe(
    "The program to run in the dev container, and its first arguments.",
  );

const copyEntry = z.union([
  homePath,
  z.strictObject({
    from: homePath.describe("The file or folder on your machine."),
    to: homePath
      .optional()
      .describe("Where it goes in the container. Defaults to `from`."),
    only: z
      .array(z.string())
      .optional()
      .describe(
        "For a JSON file: copy only these top-level keys, and keep the rest of the container's file.",
      ),
    omit: z
      .array(z.string())
      .optional()
      .describe("For a JSON file: leave out these top-level keys."),
  }),
]);

const settings = {
  env: z
    .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/))
    .optional()
    .describe(
      "Environment variables to forward from your machine. Everything that runs in the container can read them.",
    ),
  copy: z
    .array(copyEntry)
    .optional()
    .describe(
      "Files and folders to copy from your home folder each time weka starts the container. They replace the container's own.",
    ),
  persist: z
    .array(homePath)
    .optional()
    .describe(
      "Folders in the container's home folder to keep in a volume, which the repository's worktrees share.",
    ),
};

/** A harness in weka.json. */
const harness = z.union([command, z.strictObject({ command, ...settings })]);

/** The built-in harness in weka.json. What it leaves out keeps its default. */
const builtIn = z.union([
  command,
  z.strictObject({ command: command.optional(), ...settings }),
]);

function checkNames(harnesses: object, ctx: z.RefinementCtx): void {
  for (const name of Object.keys(harnesses)) {
    const message = RESERVED_NAMES.includes(name)
      ? `'${name}' is a weka command, so a harness can't have this name`
      : NAME_PATTERN.test(name)
        ? undefined
        : "use lowercase letters, digits and hyphens, starting with a letter";
    if (message !== undefined) {
      ctx.addIssue({ code: "custom", path: [name], message });
    }
  }
}

export const harnessesSchema = z
  .object({ claude: builtIn.optional() })
  .catchall(harness)
  .superRefine(checkNames)
  .optional()
  .describe(
    "Coding agents and other tools to run in the dev container, by name. `weka <name>` runs one. `claude` is built in.",
  );

type HarnessesConfig = z.infer<typeof harnessesSchema>;

export interface CopyEntry {
  from: string;
  to: string;
  only?: readonly string[] | undefined;
  omit?: readonly string[] | undefined;
  /** For a JSON file whose `env` is left out: the variables in it to copy anyway. */
  keepEnv?: RegExp;
}

export interface Harness {
  command: readonly string[];
  env: readonly string[];
  copy: readonly CopyEntry[];
  persist: readonly string[];
}

/** Where the volume that `persist` uses is mounted. It mirrors the home folder. */
export const PERSIST_DIR = "/weka/home";

const CLAUDE_DIR = "~/.claude";
/** Claude Code's own state, which also holds the user's MCP servers. */
export const CLAUDE_STATE = `${CLAUDE_DIR}/.claude.json`;

export const CLAUDE_SETTINGS = `${CLAUDE_DIR}/settings.json`;

/**
 * The variables that turn Amazon Bedrock on and choose its region and models.
 * Keys and endpoint URLs aren't here, because those can be secret.
 */
const BEDROCK_SETTINGS = new RegExp(
  `^(${[
    "CLAUDE_CODE_USE_(BEDROCK|MANTLE)",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "AWS_(DEFAULT_)?REGION",
    "ANTHROPIC_(DEFAULT_)?MODEL",
    "ANTHROPIC_DEFAULT_(FABLE|HAIKU|OPUS|SONNET)_MODEL(_NAME|_DESCRIPTION|_SUPPORTED_CAPABILITIES)?",
    "ANTHROPIC_SMALL_FAST_MODEL(_AWS_REGION)?",
    "ANTHROPIC_BEDROCK_(REGION_PREFIX|SERVICE_TIER)",
  ].join("|")})$`,
);

const CLAUDE_TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";

/**
 * The host variable that weka prefers for CLAUDE_TOKEN. Claude Code on the host
 * doesn't read it, so it keeps its own login there.
 */
export const HOST_CLAUDE_TOKEN = `WEKA_${CLAUDE_TOKEN}`;

const CLAUDE: Harness = {
  command: ["claude"],
  env: [CLAUDE_TOKEN],
  copy: [
    // Both can hold credentials.
    {
      from: CLAUDE_SETTINGS,
      to: CLAUDE_SETTINGS,
      omit: ["apiKeyHelper", "env"],
      keepEnv: BEDROCK_SETTINGS,
    },
    ...["CLAUDE.md", "agents", "commands", "skills", "themes"].map((name) => ({
      from: `${CLAUDE_DIR}/${name}`,
      to: `${CLAUDE_DIR}/${name}`,
    })),
    { from: "~/.claude.json", to: CLAUDE_STATE, only: ["mcpServers"] },
  ],
  persist: [CLAUDE_DIR],
};

/** Every harness of a weka.json, by name, with the built-in one. */
export function resolveHarnesses(
  config: HarnessesConfig,
): Map<string, Harness> {
  const harnesses = new Map<string, Harness>([["claude", CLAUDE]]);
  for (const [name, value] of Object.entries(config ?? {})) {
    if (value === undefined) continue;
    const given = Array.isArray(value) ? { command: value } : value;
    const base: Harness =
      name === "claude"
        ? CLAUDE
        : { command: [], env: [], copy: [], persist: [] };
    harnesses.set(name, {
      command: given.command ?? base.command,
      env: given.env ?? base.env,
      copy:
        given.copy?.map((entry) =>
          typeof entry === "string"
            ? { from: entry, to: entry }
            : { ...entry, to: entry.to ?? entry.from },
        ) ?? base.copy,
      persist: given.persist ?? base.persist,
    });
  }
  return harnesses;
}

type Section = Readonly<Record<string, unknown>>;

function entriesOf(section: Section, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(section[key] ?? {}));
}

/**
 * The remoteEnv entries that the harnesses need, without those that the
 * devcontainer section or the `env` section (`declared`) sets itself. They only
 * name the variables, so no value is written to a file. `hostEnv` decides which
 * host variable Claude's token comes from.
 */
export function harnessEnv(
  harnesses: ReadonlyMap<string, Harness>,
  devcontainer: Section,
  declared: readonly DeclaredVariable[],
  hostEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const { env: names } of harnesses.values()) {
    for (const name of names) env[name] = `\${localEnv:${name}}`;
  }
  if (CLAUDE_TOKEN in env && envVariable(hostEnv, HOST_CLAUDE_TOKEN)) {
    env[CLAUDE_TOKEN] = `\${localEnv:${HOST_CLAUDE_TOKEN}}`;
  }
  if (harnesses.get("claude")?.persist.includes(CLAUDE_DIR)) {
    // Without it, .claude.json is outside the folder, and lost with the container.
    env["CLAUDE_CONFIG_DIR"] = CLAUDE_DIR.replace("~", PERSIST_DIR);
  }
  const own = {
    ...entriesOf(devcontainer, "containerEnv"),
    ...entriesOf(devcontainer, "remoteEnv"),
    ...Object.fromEntries(declared.map(({ name }) => [name, true])),
  };
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !Object.hasOwn(own, name)),
  );
}

/**
 * What `devcontainer exec` needs in its environment for Claude's token. The
 * generated devcontainer.json names the host variable that was set at the last
 * `weka up`, so both get the token. Not for VS Code: Claude Code's extension on
 * the host would use it.
 */
export function claudeTokenEnv(
  harnesses: ReadonlyMap<string, Harness>,
  devcontainer: Section,
  declared: readonly DeclaredVariable[],
  hostEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const forwarded = harnessEnv(harnesses, devcontainer, declared, hostEnv);
  if (!(CLAUDE_TOKEN in forwarded)) return {};
  const token =
    envVariable(hostEnv, HOST_CLAUDE_TOKEN) ||
    envVariable(hostEnv, CLAUDE_TOKEN);
  return token ? { [HOST_CLAUDE_TOKEN]: token, [CLAUDE_TOKEN]: token } : {};
}

/** Any of these signs Claude Code in, or makes it use another provider. */
const CLAUDE_AUTH = [
  CLAUDE_TOKEN,
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

/** Whether the container's environment signs Claude Code in, given the host's environment. */
export function claudeIsSignedIn(
  harnesses: ReadonlyMap<string, Harness>,
  devcontainer: Section,
  declared: readonly DeclaredVariable[],
  hostEnv: NodeJS.ProcessEnv,
): boolean {
  const env: Record<string, unknown> = {
    ...entriesOf(devcontainer, "containerEnv"),
    ...harnessEnv(harnesses, devcontainer, declared, hostEnv),
    ...entriesOf(devcontainer, "remoteEnv"),
  };
  return CLAUDE_AUTH.some((name) => {
    const own = declared.find((v) => v.name === name && v.value !== undefined);
    // Only the lifecycle commands get a setup variable.
    if (own !== undefined) return own.lifetime !== "setup" && own.value !== "";
    const value = env[name];
    if (typeof value !== "string") return false;
    const variables = { localWorkspaceFolder: "", env: hostEnv };
    return substituteVariables(value, variables) !== "";
  });
}
