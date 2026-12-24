import { exec } from "./exec.mts";
import { isOlderThan } from "./version.mts";

export interface Prerequisite {
  name: string;
  command: string;
  args: string[];
  hint: string;
}

/** The oldest Node.js that runs weka. */
export const MINIMUM_NODE = "22.18.0";

/**
 * Tools weka needs on PATH. Node is listed for its install hint, but it is
 * checked by version (see checkPrerequisites), not by running it.
 */
export const PREREQUISITES: readonly Prerequisite[] = [
  {
    name: "git",
    command: "git",
    args: ["--version"],
    hint: "https://git-scm.com/downloads",
  },
  {
    name: "docker",
    command: "docker",
    args: ["--version"],
    hint:
      process.platform === "win32"
        ? "https://docs.docker.com/get-docker/ (or Podman: https://podman.io/docs/installation)"
        : "https://docs.docker.com/get-docker/ (or Podman with its docker-compatible `docker` command: https://podman.io/docs/installation)",
  },
  {
    name: "node",
    command: "node",
    args: ["--version"],
    hint: "https://nodejs.org",
  },
];

/** Runs a command and reports whether it succeeded. */
export type Runner = (command: string, args: string[]) => { ok: boolean };

/** Runs the command with exec, giving up after 10 seconds. */
export const defaultRunner: Runner = (command, args) => ({
  ok: exec(command, args, { timeoutMs: 10_000 }).ok,
});

/**
 * Returns one problem line per missing prerequisite. An empty list means all
 * good. `tools` limits the check to the prerequisites with those names.
 */
export function checkPrerequisites(
  options: {
    run?: Runner;
    nodeVersion?: string;
    tools?: readonly string[];
  } = {},
): string[] {
  const run = options.run ?? defaultRunner;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const problems: string[] = [];
  for (const tool of PREREQUISITES) {
    if (options.tools?.includes(tool.name) === false) continue;
    if (tool.name === "node") {
      if (isOlderThan(nodeVersion, MINIMUM_NODE)) {
        problems.push(
          `node ${nodeVersion} is older than ${MINIMUM_NODE}. Install a newer one: https://nodejs.org`,
        );
      }
      continue;
    }
    if (!run(tool.command, tool.args).ok) {
      problems.push(
        `${tool.name} isn't installed or isn't on PATH. Install it: ${tool.hint}`,
      );
    }
  }
  return problems;
}

/** Runs `docker info`. Podman makes it wait while it builds an image or creates a container. */
const engineRunner: Runner = (command, args) => ({
  ok: exec(command, args, { timeoutMs: 60_000 }).ok,
});

/**
 * Checks that the container engine answers, by running `docker info`.
 * Podman's docker-compatible command works here too. Returns a problem line, or undefined when it works.
 */
export function checkContainerEngine(
  options: { run?: Runner } = {},
): string | undefined {
  const run = options.run ?? engineRunner;
  if (run("docker", ["info"]).ok) {
    return undefined;
  }
  return "the container engine isn't running or isn't reachable (docker info failed). Start Docker or Podman and try again.";
}

/** Formats problem lines as one message, one bullet per problem. */
export function prerequisiteError(problems: string[]): string {
  const bullets = problems.map((problem) => `  - ${problem}\n`).join("");
  return `weka: missing prerequisites:\n${bullets}`;
}
