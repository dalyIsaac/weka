import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { findCommand } from "../../src/commands.mts";
import { RESERVED_NAMES } from "../../src/harnesses.mts";
import { objectOrEmpty } from "./json.mts";

import type { Config } from "../../src/config.mts";

/** Port names as weka.json accepts them: lowercase kebab-case. */
const PORT_NAME_REGEX = "[a-z][a-z0-9]{0,5}(-[a-z0-9]{1,5}){0,2}";

const PRERELEASE_WORDS = ["alpha", "beta", "rc", "x", "a-b", "0a", "pre-1"];

function drawPrereleaseIdentifier(tc: TestCase): string {
  if (tc.draw(gs.booleans())) {
    return String(tc.draw(gs.integers({ minValue: 0, maxValue: 30 })));
  }
  return tc.draw(gs.sampledFrom(PRERELEASE_WORDS));
}

/** Draws a semver version, sometimes with a prerelease. */
function drawVersion(tc: TestCase): string {
  const major = tc.draw(gs.integers({ minValue: 0, maxValue: 20 }));
  const minor = tc.draw(gs.integers({ minValue: 0, maxValue: 20 }));
  const patch = tc.draw(gs.integers({ minValue: 0, maxValue: 20 }));
  const base = `${major}.${minor}.${patch}`;
  if (!tc.draw(gs.booleans())) return base;
  const count = tc.draw(gs.integers({ minValue: 1, maxValue: 3 }));
  const identifiers = Array.from({ length: count }, () =>
    drawPrereleaseIdentifier(tc),
  );
  return `${base}-${identifiers.join(".")}`;
}

/** Semver versions, including prereleases. */
export function semverVersion(): gs.PrintableGenerator<string> {
  return gs.composite(drawVersion);
}

/** Branch names such as `feat/web-ui`. */
export function branchName(): gs.PrintableGenerator<string> {
  return gs.fromRegex("[a-z][a-z0-9-]{0,11}(/[a-z][a-z0-9-]{0,7})?", {
    fullmatch: true,
  });
}

/** Port names: lowercase kebab-case, starting with a letter. */
export function portName(): gs.PrintableGenerator<string> {
  return gs.fromRegex(PORT_NAME_REGEX, { fullmatch: true });
}

/** A devcontainer object using only simple keys, never a rejected one. Always has an image. */
export function drawDevcontainer(tc: TestCase): Record<string, unknown> {
  const simpleString = gs.fromRegex("[A-Za-z0-9_./:-]{1,20}", {
    fullmatch: true,
  });
  // The devcontainer schema requires one of image, dockerFile or dockerComposeFile.
  const out: Record<string, unknown> = { image: tc.draw(simpleString) };
  if (tc.draw(gs.booleans())) {
    out["postCreateCommand"] = tc.draw(simpleString);
  }
  if (tc.draw(gs.booleans())) out["remoteUser"] = tc.draw(simpleString);
  if (tc.draw(gs.booleans())) {
    const env = tc.draw(
      gs.arrays(gs.tuples(portName(), simpleString), {
        maxSize: 3,
        uniqueBy: (pair: [string, string]) => pair[0],
      }),
    );
    out["containerEnv"] = Object.fromEntries(env);
  }
  return out;
}

/** Run args that weka doesn't own: they pass through to the dev container unchanged. */
const CLEAN_RUN_ARGS: string[][] = [
  ["--rm"],
  ["--cap-add", "SYS_PTRACE"],
  ["--privileged"],
  ["--label", "team=core"],
  ["--label", "weka.other=1"],
  ["--label", "weka.configs=1"],
  ["-l", "team=core"],
  ["-lweka.other=1"],
  ["--env", "A=1"],
  ["--network", "host"],
  ["-v", "/a:/b"],
  ["-it"],
  ["-d"],
  ["-eFOOP=1"],
  ["-e", "P=1"],
];

/**
 * Run args weka owns, in each spelling: the container name, published ports
 * and weka's own labels. Each one conflicts with weka.json (see ownedFieldProblems).
 */
const CONFLICTING_RUN_ARGS: string[][] = [
  ["--name", "x"],
  ["--name=x"],
  ["--name"],
  ["-p", "3000:3000"],
  ["-p3000:3000"],
  ["--publish", "3000:3000"],
  ["--publish=3000:3000"],
  ["-P"],
  ["--publish-all"],
  ["--label", "weka.worktree=bad"],
  ["--label", "weka.repo=x"],
  ["--label=weka.repo=x"],
  ["-l", "weka.repo=x"],
  ["-lweka.worktree=x"],
  ["--label", "weka.config=x"],
  ["--label=weka.config=x"],
  ["-lweka.config"],
  ["--label", "weka.repo"],
  ["--label=weka.worktree"],
  ["-dP"],
  ["-dp8080:80"],
  ["-Pd"],
  ["-itP"],
  ["-e", "WEKA_PORT_WEB=1"],
  ["--env=WEKA_PORT_WEB=1"],
  ["-eWEKA_HOST_PORT_X=1"],
  ["--env", "WEKA_HOST_PORT_X=1"],
  ["-e", "WEKA_DEVCONTAINER=0"],
];

/** A user's runArgs with no conflicts, as a flat list in its original order. */
export function drawRunArgs(tc: TestCase): string[] {
  const picks = tc.draw(
    gs.arrays(gs.sampledFrom(CLEAN_RUN_ARGS), { maxSize: 6 }),
  );
  return picks.flat();
}

/** A user's runArgs with at least one conflict with weka's own, mixed in with clean args. */
export function drawConflictingRunArgs(tc: TestCase): string[] {
  const clean = drawRunArgs(tc);
  const conflicts = tc.draw(
    gs.arrays(gs.sampledFrom(CONFLICTING_RUN_ARGS), { minSize: 1, maxSize: 3 }),
  );
  const at = tc.draw(gs.integers({ minValue: 0, maxValue: clean.length }));
  return [...clean.slice(0, at), ...conflicts.flat(), ...clean.slice(at)];
}

/** A path in the home folder, as harnesses accept them. */
function homePath(): gs.PrintableGenerator<string> {
  return gs.fromRegex("~(/[.]?[a-z][a-z .-]{0,5}){1,3}", { fullmatch: true });
}

/** The names of environment variables. */
export function variableName(): gs.PrintableGenerator<string> {
  return gs.fromRegex("[A-Za-z_][A-Za-z0-9_]{0,8}", { fullmatch: true });
}

/** A harness as weka.json accepts it, always with a command. */
function drawHarness(tc: TestCase): unknown {
  const words = gs.arrays(gs.text({ minSize: 1, maxSize: 5 }), {
    minSize: 1,
    maxSize: 3,
  });
  const command = tc.draw(words);
  if (tc.draw(gs.booleans())) return command;
  const harness: Record<string, unknown> = { command };
  if (tc.draw(gs.booleans())) {
    harness["env"] = tc.draw(gs.arrays(variableName(), { maxSize: 3 }));
  }
  if (tc.draw(gs.booleans())) {
    harness["persist"] = tc.draw(gs.arrays(homePath(), { maxSize: 3 }));
  }
  if (tc.draw(gs.booleans())) {
    harness["copy"] = [
      tc.draw(homePath()),
      { from: tc.draw(homePath()), to: tc.draw(homePath()), omit: ["a"] },
      { from: tc.draw(homePath()), only: ["a", "b"] },
    ].slice(tc.draw(gs.integers({ minValue: 0, maxValue: 3 })));
  }
  return harness;
}

/** A valid `harnesses` section. */
export function drawHarnesses(tc: TestCase): Record<string, unknown> {
  const names = tc
    .draw(gs.arrays(portName(), { maxSize: 3, unique: true }))
    .filter((name) => !RESERVED_NAMES.includes(name));
  if (tc.draw(gs.booleans())) names.push("claude");
  return Object.fromEntries(names.map((name) => [name, drawHarness(tc)]));
}

/** `harnesses` sections that are wrong in one way, or that look wrong and aren't. */
const EDGE_HARNESSES: unknown[] = [
  { rm: ["x"] },
  { list: ["x"] },
  { rmx: ["x"] },
  { Tool: ["x"] },
  { "a--b": ["x"] },
  { tool: [] },
  { tool: [""] },
  { tool: "x" },
  { tool: {} },
  { tool: { env: ["A"] } },
  { claude: {} },
  { claude: { env: ["A"] } },
  { claude: { command: [] } },
  { claude: [] },
  { tool: { command: ["x"], extra: 1 } },
  { tool: { command: ["x"], env: ["A-B"] } },
  { tool: { command: ["x"], env: ["1A"] } },
  { tool: { command: ["x"], persist: ["~"] } },
  { tool: { command: ["x"], persist: ["~/"] } },
  { tool: { command: ["x"], persist: ["/etc"] } },
  { tool: { command: ["x"], persist: ["~/a/../../b"] } },
  { tool: { command: ["x"], persist: ["~/.."] } },
  { tool: { command: ["x"], persist: ["~/..a"] } },
  { tool: { command: ["x"], persist: ["~/a\\b"] } },
  { tool: { command: ["x"], copy: ["~/./a"] } },
  { tool: { command: ["x"], copy: [{ to: "~/a" }] } },
  { tool: { command: ["x"], copy: [{ from: "~/a", to: "b" }] } },
  { tool: { command: ["x"], copy: [{ from: "~/a", only: "b" }] } },
];

/** Few names, so that variables often share a host variable. */
const ENV_NAMES = ["A", "b_1", "_X", "TOKEN", "WEKA_TOKEN", "WEKA_PORT"];

/** Values that are easy to get wrong in JSON, in a variable reference or on a terminal. */
function envText(): gs.PrintableGenerator<string> {
  return gs.composite((tc) =>
    tc.draw(gs.booleans())
      ? tc.draw(
          gs.sampledFrom([
            "",
            "a:b",
            "a}b",
            "$x",
            "one\ntwo\n",
            "'\"\\",
            "a=b",
          ]),
        )
      : tc.draw(gs.text({ maxSize: 12 })).replaceAll("\0", ""),
  );
}

export type EnvSection = NonNullable<Config["env"]>;

/** A valid `env` section of weka.json. */
export function drawEnvSection(tc: TestCase): EnvSection {
  const names = tc.draw(
    gs.arrays(gs.sampledFrom(ENV_NAMES), { maxSize: 5, unique: true }),
  );
  const section: EnvSection = {};
  for (const name of names) {
    const lifetime = tc.draw(
      gs.sampledFrom([undefined, "container", "session", "setup"] as const),
    );
    const kind = tc.draw(gs.integers({ minValue: 0, maxValue: 2 }));
    const value = tc.draw(envText()).replaceAll("${", "");
    const fromHost = tc.draw(gs.sampledFrom(ENV_NAMES));
    const rest = lifetime === undefined ? {} : { lifetime };
    section[name] =
      kind === 0
        ? { value, ...rest }
        : kind === 1
          ? { fromHost, ...rest }
          : { fromHost, value, ...rest };
  }
  return section;
}

/** An environment that sets some of the variables a drawn section reads. */
export function drawHostEnv(tc: TestCase): Record<string, string> {
  const names = tc.draw(
    gs.arrays(gs.sampledFrom(ENV_NAMES), { maxSize: 6, unique: true }),
  );
  return Object.fromEntries(names.map((name) => [name, tc.draw(envText())]));
}

/** `env` sections that are valid, or just barely not. */
const EDITED_ENVS: unknown[] = [
  { "A-B": { value: "x" } },
  { "1A": { value: "x" } },
  { "": { value: "x" } },
  { WEKA_DEVCONTAINER: { value: "0" } },
  { WEKA_DEVCONTAINERS: { value: "0" } },
  { WEKA_PORT_WEB: { value: "1" } },
  { WEKA_HOST_PORT_WEB: { fromHost: "A" } },
  { GIT_CONFIG_COUNT: { value: "1" } },
  { GIT_CONFIG_KEY_0: { value: "1" } },
  { GIT_CONFIG_GLOBAL: { value: "/x" } },
  { A: {} },
  { A: "x" },
  { A: { lifetime: "setup" } },
  { A: { value: 1 } },
  { A: { value: "${localEnv:B}" } },
  { A: { value: "one\n${B}" } },
  { A: { value: "$B {" } },
  { A: { fromHost: "" } },
  { A: { fromHost: "B:C" } },
  { A: { fromHost: "B", lifetime: "always" } },
  { A: { fromHost: "B", other: 1 } },
];

/** A valid `cli` section of weka.json, with paths that a shell could trip over. */
export function drawCliSection(tc: TestCase): Record<string, string> {
  const names = tc.draw(
    gs.arrays(
      gs.fromRegex("[a-v0-9][A-Za-z0-9._-]{0,6}", { fullmatch: true }),
      { maxSize: 3, unique: true },
    ),
  );
  const part = gs.sampledFrom(["a", "é b", "$HOME", "it's", '"', "..x", "`w`"]);
  return Object.fromEntries(
    names
      .filter((name) => name !== "node")
      .map((name, index) => [
        name,
        [...tc.draw(gs.arrays(part, { maxSize: 2 })), `${index}.mjs`].join("/"),
      ]),
  );
}

/** `cli` sections that are valid, or just barely not. */
const EDITED_CLIS: unknown[] = [
  { weka: "a.mts" },
  { node: "a.mts" },
  { nodes: "a.mts" },
  { "my cli": "a.mts" },
  { "-x": "a.mts" },
  { "": "a.mts" },
  { "a;b": "a.mts" },
  { kaka: "" },
  { kaka: "/a.mts" },
  { kaka: "../a.mts" },
  { kaka: "tools/../../a.mts" },
  { kaka: "tools/.." },
  { kaka: "..tools/a..mts" },
  { kaka: "tools\\a.mts" },
  { kaka: "a\nb" },
  { kaka: 1 },
];

/** A valid weka.json value (never with duplicate port numbers). */
export function drawWekaConfig(tc: TestCase): Record<string, unknown> {
  const config: Record<string, unknown> = {
    minimumVersion: drawVersion(tc),
  };
  if (tc.draw(gs.booleans())) {
    config["worktreesFolder"] = tc.draw(
      gs.fromRegex("[a-z][a-z0-9._/-]{0,15}", { fullmatch: true }),
    );
  }
  if (tc.draw(gs.booleans())) config["defaultBranch"] = tc.draw(branchName());
  if (tc.draw(gs.booleans())) {
    const count = tc.draw(gs.integers({ minValue: 1, maxValue: 4 }));
    const names = tc.draw(
      gs.arrays(portName(), { minSize: count, maxSize: count, unique: true }),
    );
    const ports = tc.draw(
      gs.arrays(portNumber(), {
        minSize: count,
        maxSize: count,
        unique: true,
      }),
    );
    config["ports"] = Object.fromEntries(
      names.map((name, i) => [name, ports[i]]),
    );
  }
  if (tc.draw(gs.booleans())) config["harnesses"] = drawHarnesses(tc);
  if (tc.draw(gs.booleans())) config["env"] = drawEnvSection(tc);
  if (tc.draw(gs.booleans())) config["cli"] = drawCliSection(tc);
  if (tc.draw(gs.booleans())) config["podman"] = { uid: 1001, gid: 1002 };
  if (tc.draw(gs.booleans())) config["devcontainer"] = drawDevcontainer(tc);
  return config;
}

/** Generates valid weka.json values. */
export function wekaConfig(): gs.PrintableGenerator<Record<string, unknown>> {
  return gs.composite(drawWekaConfig);
}

/** The devcontainer keys weka rejects (see UNSUPPORTED_DEVCONTAINER_PROPERTIES). */
export const REJECTED_DEVCONTAINER_KEYS = [
  "features",
  "overrideFeatureInstallOrder",
  "forwardPorts",
  "portsAttributes",
  "otherPortsAttributes",
  "appPort",
  "name",
  "workspaceMount",
] as const;

export const MUTATIONS = [
  "dropMinimumVersion",
  "unknownKey",
  "badDefaultBranch",
  "uppercasePortName",
  "portZero",
  "port70000",
  "rejectedDevcontainerKey",
] as const;

export type Mutation = (typeof MUTATIONS)[number];

/** Applies one invalid mutation to a valid config. Returns a new object. */
export function mutateConfig(
  config: Record<string, unknown>,
  mutation: Mutation,
  key: (typeof REJECTED_DEVCONTAINER_KEYS)[number],
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...config };
  switch (mutation) {
    case "dropMinimumVersion":
      delete copy["minimumVersion"];
      return copy;
    case "unknownKey":
      copy["notAWekaKey"] = true;
      return copy;
    case "badDefaultBranch":
      copy["defaultBranch"] = "feature..x";
      return copy;
    case "uppercasePortName":
      copy["ports"] = { ...objectOrEmpty(copy["ports"]), WebApp: 3000 };
      return copy;
    case "portZero":
      copy["ports"] = { ...objectOrEmpty(copy["ports"]), web: 0 };
      return copy;
    case "port70000":
      copy["ports"] = { ...objectOrEmpty(copy["ports"]), web: 70000 };
      return copy;
    default:
      copy["devcontainer"] = {
        ...objectOrEmpty(copy["devcontainer"]),
        [key]: key === "name" ? "x" : {},
      };
      return copy;
  }
}

const BIG_PARTS = [
  "9007199254740991",
  "9007199254740992",
  "9007199254740993",
  "18446744073709551616",
];

function drawBigPart(tc: TestCase): string {
  const kind = tc.draw(gs.integers({ minValue: 0, maxValue: 2 }));
  if (kind === 0)
    return String(tc.draw(gs.integers({ minValue: 0, maxValue: 3 })));
  if (kind === 1) return tc.draw(gs.sampledFrom(BIG_PARTS));
  return tc.draw(gs.fromRegex("[1-9][0-9]{15,30}", { fullmatch: true }));
}

/** Draws a release version whose parts may exceed Number.MAX_SAFE_INTEGER. */
function drawBigVersion(tc: TestCase): string {
  return [drawBigPart(tc), drawBigPart(tc), drawBigPart(tc)].join(".");
}

/** Release versions with huge parts (no prerelease). */
export function bigVersion(): gs.PrintableGenerator<string> {
  return gs.composite(drawBigVersion);
}

/** A version equal to `version` or one step away in one part. Release versions only. */
export function drawNearbyVersion(tc: TestCase, version: string): string {
  const parts = version.split(".").map((part) => BigInt(part));
  const index = tc.draw(gs.integers({ minValue: 0, maxValue: 2 }));
  const delta = BigInt(tc.draw(gs.integers({ minValue: -1, maxValue: 1 })));
  const current = parts[index] ?? 0n;
  parts[index] = current + delta < 0n ? 0n : current + delta;
  return parts.join(".");
}

/** Port numbers, with the edges of the valid range over-represented. */
export function portNumber(): gs.PrintableGenerator<number> {
  return gs.composite((tc) =>
    tc.draw(gs.booleans())
      ? tc.draw(gs.sampledFrom([1, 2, 65534, 65535]))
      : tc.draw(gs.integers({ minValue: 1, maxValue: 65535 })),
  );
}

const WRONG_TYPE_VALUES: unknown[] = [null, true, 5, "text", [], {}, [1]];
const BAD_PORT_VALUES: unknown[] = [
  0,
  1,
  65535,
  65536,
  -1,
  1.5,
  2 ** 53,
  "80",
  null,
  true,
  [80],
  {},
];
const MINIMUM_VERSIONS = [
  "1.0",
  "v1.0.0",
  "1.0.0+build",
  "01.0.0",
  "1.00.0",
  "1.0.00",
  "1.0.0-01",
  "1.0.0-",
  "1.0.0-rc.",
  "1.0.0-rc.1",
  "1.0.0-0",
  "1.0.0-a_b",
  " 1.0.0",
  "1.0.0 ",
  "",
  "1",
  "1.0.0.0",
  "0.0.0",
  "99999999999999999999.0.0",
  "1.0.0-alpha-1.x",
];
const PORT_NAME_MUTATIONS = [
  "add uppercase",
  "uppercase first",
  "trailing hyphen",
  "leading digit",
  "double hyphen",
  "underscore",
  "empty",
  "leading hyphen",
  "append digit",
  "drop last",
  "space",
] as const;

function mutatePortName(name: string, how: string): string {
  switch (how) {
    case "add uppercase":
      return `${name}X`;
    case "uppercase first":
      return name.charAt(0).toUpperCase() + name.slice(1);
    case "trailing hyphen":
      return `${name}-`;
    case "leading digit":
      return `1${name}`;
    case "double hyphen":
      return `${name}--a`;
    case "underscore":
      return `${name}_a`;
    case "empty":
      return "";
    case "leading hyphen":
      return `-${name}`;
    case "append digit":
      return `${name}9`;
    case "drop last":
      return name.slice(0, -1);
    default:
      return `${name} a`;
  }
}

const TOP_LEVEL_KEYS = [
  "$schema",
  "minimumVersion",
  "worktreesFolder",
  "defaultBranch",
  "ports",
  "env",
  "cli",
  "podman",
] as const;

/** Default branch values weka.json rejects: empty, spaces, git-forbidden characters and shapes. */
const BAD_DEFAULT_BRANCHES: unknown[] = [
  "",
  " ",
  "a b",
  "a\tb",
  "a..b",
  "-main",
  "main/",
  "/main",
  "main.",
  "a//b",
  "a/.b",
  "x.lock",
  "a/x.lock/b",
  "a@{b",
  "HEAD",
  "a~b",
  "a^b",
  "a:b",
  "a?b",
  "a*b",
  "a[b",
  "a\\b",
  5,
  null,
];

/** Values of the network section, right and wrong. */
const EDGE_NETWORKS: readonly unknown[] = [
  false,
  true,
  {},
  { defaults: false },
  { defaults: "no" },
  { allow: "pypi.org" },
  ...["pypi.org", "localhost", "10.0.0.0/8", "1.2.3.4"].map((host) => ({
    allow: [host],
  })),
  ...[
    "*.org",
    "10.0.0.0/33",
    "1.2.3.400",
    "https://a.org",
    "A.org",
    "a:1",
    "",
  ].map((host) => ({ allow: [host] })),
];

/** Values of the podman section, right and wrong. */
const EDGE_PODMANS: readonly unknown[] = [
  {},
  { gid: 5 },
  { name: "node" },
  ...[0, 1, 65535, 65536, 1.5, "1001"].map((uid) => ({ uid })),
];

/**
 * Applies one structure-aware edit to a valid config, so the result is often
 * still valid and often just barely invalid. Returns a new object.
 */
function drawConfigEdit(
  tc: TestCase,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...config };
  const kind = tc.draw(gs.integers({ minValue: 0, maxValue: 13 }));
  switch (kind) {
    case 0: {
      const key = tc.draw(gs.sampledFrom([...TOP_LEVEL_KEYS]));
      copy[key] = tc.draw(gs.sampledFrom(WRONG_TYPE_VALUES));
      return copy;
    }
    case 1: {
      const ports = objectOrEmpty(copy["ports"]);
      const names = Object.keys(ports);
      const name = names.length === 0 ? "web" : tc.draw(gs.sampledFrom(names));
      ports[name] = tc.draw(gs.sampledFrom(BAD_PORT_VALUES));
      copy["ports"] = ports;
      return copy;
    }
    case 2: {
      const ports = objectOrEmpty(copy["ports"]);
      const names = Object.keys(ports);
      const name = names.length === 0 ? "web" : tc.draw(gs.sampledFrom(names));
      const value = ports[name] ?? 3000;
      delete ports[name];
      const how = tc.draw(gs.sampledFrom([...PORT_NAME_MUTATIONS]));
      ports[mutatePortName(name, how)] = value;
      copy["ports"] = ports;
      return copy;
    }
    case 3: {
      const key = tc.draw(gs.sampledFrom([...TOP_LEVEL_KEYS]));
      delete copy[key];
      return copy;
    }
    case 4: {
      copy["$schema"] = tc.draw(
        gs.sampledFrom<unknown>(["./.weka/schema.json", "", 5, null, ["x"]]),
      );
      return copy;
    }
    case 5: {
      copy["worktreesFolder"] = tc.draw(
        gs.sampledFrom<unknown>(["", "a", "../x", " ", 0, null]),
      );
      return copy;
    }
    case 6: {
      copy["minimumVersion"] = tc.draw(gs.sampledFrom(MINIMUM_VERSIONS));
      return copy;
    }
    case 7: {
      copy["defaultBranch"] = tc.draw(gs.sampledFrom(BAD_DEFAULT_BRANCHES));
      return copy;
    }
    case 8: {
      copy["harnesses"] = tc.draw(gs.sampledFrom(EDGE_HARNESSES));
      return copy;
    }
    case 9: {
      copy["env"] = tc.draw(gs.sampledFrom(EDITED_ENVS));
      return copy;
    }
    case 10: {
      copy["network"] = tc.draw(gs.sampledFrom(EDGE_NETWORKS));
      return copy;
    }
    case 11: {
      copy["cli"] = tc.draw(gs.sampledFrom(EDITED_CLIS));
      return copy;
    }
    case 12: {
      copy["podman"] = tc.draw(gs.sampledFrom(EDGE_PODMANS));
      return copy;
    }
    default: {
      const extra = tc.draw(gs.fromRegex("[a-zA-Z]{1,6}", { fullmatch: true }));
      copy[extra] = tc.draw(gs.sampledFrom(WRONG_TYPE_VALUES));
      return copy;
    }
  }
}

/** A valid config with zero to three structure-aware edits applied. */
export function editedWekaConfig(): gs.PrintableGenerator<
  Record<string, unknown>
> {
  return gs.composite((tc) => {
    let config = drawWekaConfig(tc);
    const edits = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
    for (let i = 0; i < edits; i++) config = drawConfigEdit(tc, config);
    return config;
  });
}

/** Mutations of a port name that always make it invalid. */
const INVALID_PORT_NAME_MUTATIONS = [
  "add uppercase",
  "uppercase first",
  "trailing hyphen",
  "leading digit",
  "double hyphen",
  "underscore",
  "empty",
  "leading hyphen",
  "space",
] as const;

/** Draws a name derived from the valid port name `name` that is not valid kebab-case. */
export function drawInvalidPortName(tc: TestCase, name: string): string {
  return mutatePortName(
    name,
    tc.draw(gs.sampledFrom([...INVALID_PORT_NAME_MUTATIONS])),
  );
}

const HELP_AND_VERSION = new Set(["-h", "--help", "-v", "--version"]);

/**
 * Words that are neither a command, an alias nor a flag weka handles. With
 * `dashes` they start with `-`, so weka reports an unknown option.
 */
export function drawUnknownCommandName(tc: TestCase, dashes: boolean): string {
  const name = tc.draw(
    gs.fromRegex(dashes ? "-{1,2}[a-z][a-z0-9-]{0,8}" : "[a-z][a-z0-9-]{0,8}", {
      fullmatch: true,
    }),
  );
  tc.assume(findCommand(name) === undefined && !HELP_AND_VERSION.has(name));
  return name;
}

/** Words that parse as positional arguments: no leading dash. */
export function positionalWord(): gs.PrintableGenerator<string> {
  return gs.fromRegex("[a-z0-9][a-z0-9._]{0,8}", { fullmatch: true });
}

/** A lowercase DNS-style host name. */
export function hostName(): gs.PrintableGenerator<string> {
  return gs.fromRegex("[a-z][a-z0-9]{1,8}\\.(com|org|net)", {
    fullmatch: true,
  });
}

/** A lowercase owner or repository name. */
export function repoSegment(): gs.PrintableGenerator<string> {
  return gs.fromRegex("[a-z][a-z0-9-]{0,8}", { fullmatch: true });
}

/** The cosmetic decorations that must not change which repository a URL names. */
export interface UrlDecorations {
  gitSuffix: boolean;
  slashes: string;
  upperHost: boolean;
}

export function drawUrlDecorations(tc: TestCase): UrlDecorations {
  return {
    gitSuffix: tc.draw(gs.booleans()),
    slashes: "/".repeat(tc.draw(gs.integers({ minValue: 0, maxValue: 2 }))),
    upperHost: tc.draw(gs.booleans()),
  };
}

/** An https or scp-style ssh URL for a repository, sometimes decorated. */
export function drawRemoteUrl(tc: TestCase): string {
  const host = tc.draw(hostName());
  const path = `${tc.draw(repoSegment())}/${tc.draw(repoSegment())}`;
  if (tc.draw(gs.booleans())) return `git@${host}:${path}`;
  const { gitSuffix, slashes, upperHost } = drawUrlDecorations(tc);
  const shownHost = upperHost ? host.toUpperCase() : host;
  return `https://${shownHost}/${path}${gitSuffix ? ".git" : ""}${slashes}`;
}

/** Pieces that are unsafe in folder, branch or container names. */
const UNSAFE_WORDS = [
  "CON",
  "nul",
  "COM1.txt",
  "lpt9.log",
  "AUX",
  "",
  " ",
  ".",
  "...",
  "-",
  "--",
  "trailing.",
  "trailing-",
  "/",
  "\\",
  "a:b",
  "*?",
  "x y",
  "feature/x",
  "\t",
  "é",
  "日本語",
  "😀",
];

/** Names that slugify has to make safe: slashes, spaces, dots, unicode, device names, empty-ish text. */
export function unsafeName(): gs.PrintableGenerator<string> {
  return gs.composite((tc) => {
    const count = tc.draw(gs.integers({ minValue: 0, maxValue: 4 }));
    const separator = tc.draw(gs.sampledFrom(["", " ", ".", "-", "/"]));
    const parts = Array.from({ length: count }, () =>
      tc.draw(gs.oneOf(gs.sampledFrom(UNSAFE_WORDS), gs.text({ maxSize: 40 }))),
    );
    return parts.join(separator);
  });
}

/** Pieces of an argument that a shell, cmd.exe or an option parser could change. */
const HARD_ARGUMENTS = [
  "",
  " ",
  "\n",
  "\r",
  "\r\n",
  "\t",
  '"',
  "'",
  "\\",
  '\\"',
  "%PATH%",
  "%1",
  "%s",
  "^",
  "&",
  "|",
  "<",
  ">",
  "!",
  "*",
  ";",
  "$HOME",
  "$1",
  "${1%.}",
  "$(id)",
  "`id`",
  "-",
  "--",
  "-h",
  "--help",
  "--container-id",
  "007",
  "1e3",
  "help",
  "é",
  "日本",
  "😀",
];

/** Any argument of a command: no NUL and no lone surrogates, which none can have. */
export function drawCommandArgument(tc: TestCase): string {
  const piece = gs.oneOf(
    gs.sampledFrom(HARD_ARGUMENTS),
    gs.text({
      maxSize: 4,
      excludeCategories: ["Cs"],
      excludeCharacters: "\0",
    }),
  );
  return tc.draw(gs.arrays(piece, { maxSize: 4 })).join("");
}
