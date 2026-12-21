#!/usr/bin/env node
// Fake `docker` and `devcontainer` CLIs for the end-to-end tests, so they run
// without a Docker daemon on Linux, macOS and Windows.
//
// Usage: node fake-docker-cli.mjs <docker|devcontainer> <args...>
//
// Environment:
//   WEKA_FAKE_DOCKER_DIR   Directory for calls.jsonl and state.json. Created if
//                          missing. Required: exits 2 when unset.
//   WEKA_FAKE_DOCKER_DOWN  "1" makes every `docker` subcommand except
//                          `--version`, and `devcontainer up`, fail as if the
//                          daemon is not running.
//   WEKA_FAKE_FAIL         "<tool>:<first arg>", e.g. "devcontainer:up". A
//                          matching call prints "fake failure" and exits 1.
//
// Each invocation is appended to calls.jsonl as {"tool","args","cwd"}.
// Containers live in state.json as {"containers":[{"id","name","labels","running"}]}.
// stop, start and rm exit 1 for a name or id that does not exist.
// Unknown subcommands exit 0 silently.

import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

const [tool, ...args] = process.argv.slice(2);
const dir = process.env.WEKA_FAKE_DOCKER_DIR;
if (!dir) {
  console.error("WEKA_FAKE_DOCKER_DIR is not set");
  process.exit(2);
}
mkdirSync(dir, { recursive: true });
const callsFile = join(dir, "calls.jsonl");
const stateFile = join(dir, "state.json");

appendFileSync(
  callsFile,
  `${JSON.stringify({ tool, args, cwd: process.cwd() })}\n`,
);

/** True when the fake daemon is down for this call. */
function daemonIsDown(name, sub) {
  if (process.env.WEKA_FAKE_DOCKER_DOWN !== "1") return false;
  if (name === "docker") return sub !== "--version";
  return name === "devcontainer" && sub === "up";
}

if (daemonIsDown(tool, args[0])) {
  console.error("Cannot connect to the Docker daemon");
  process.exit(1);
}

if (process.env.WEKA_FAKE_FAIL === `${tool}:${args[0]}`) {
  console.error("fake failure");
  process.exit(1);
}

function loadState() {
  if (!existsSync(stateFile)) return { containers: [] };
  return JSON.parse(readFileSync(stateFile, "utf8"));
}

/** Writes to a per-process temporary file, then renames it over state.json. */
function saveState(state) {
  const tmpFile = join(dir, `state.json.${process.pid}.tmp`);
  writeFileSync(tmpFile, JSON.stringify(state, null, 2));
  renameSync(tmpFile, stateFile);
}

/** Options that take a value, so that value is not read as a container name. */
const VALUE_FLAGS = new Set(["-t", "--time", "-s", "--signal"]);

/** The container names or ids in `rest`: positional arguments, skipping flag values. */
function targets(rest) {
  const names = [];
  for (let i = 0; i < rest.length; i++) {
    if (VALUE_FLAGS.has(rest[i])) i++;
    else if (!rest[i].startsWith("-")) names.push(rest[i]);
  }
  return names;
}

/** Prints the daemon's error for a missing container and returns the exit code. */
function noSuchContainer(ref) {
  console.error(`Error response from daemon: No such container: ${ref}`);
  return 1;
}

/** The container with this name or id, or undefined. */
function findContainer(state, ref) {
  return state.containers.find((c) => c.name === ref || c.id === ref);
}

/** The value after `flag` in `list`, or undefined. */
function flagValue(list, flag) {
  const index = list.indexOf(flag);
  return index >= 0 ? list[index + 1] : undefined;
}

/** Matches `k=v` (exact value) or `k` (label present). */
function matchesLabel(labels, expr) {
  const eq = expr.indexOf("=");
  if (eq < 0) return expr in labels;
  return labels[expr.slice(0, eq)] === expr.slice(eq + 1);
}

function docker(sub, rest) {
  switch (sub) {
    case "--version":
      console.log("Docker version 0.0.0-fake");
      return 0;
    case "info":
      if (rest.includes("--format")) console.log("linux 0.0.0-fake");
      return 0;
    case "ps": {
      const all = rest.includes("-a") || rest.includes("--all");
      const labelFilters = [];
      for (let i = 0; i < rest.length; i++) {
        let filter;
        if (rest[i] === "--filter") filter = rest[++i];
        else if (rest[i].startsWith("--filter=")) {
          filter = rest[i].slice("--filter=".length);
        }
        if (filter?.startsWith("label=")) {
          labelFilters.push(filter.slice("label=".length));
        }
      }
      for (const container of loadState().containers) {
        if (!all && !container.running) continue;
        if (
          !labelFilters.every((expr) => matchesLabel(container.labels, expr))
        ) {
          continue;
        }
        console.log(container.name);
      }
      return 0;
    }
    case "stop":
    case "start": {
      const state = loadState();
      let status = 0;
      for (const ref of targets(rest)) {
        const container = findContainer(state, ref);
        if (container) container.running = sub === "start";
        else status = noSuchContainer(ref);
      }
      saveState(state);
      return status;
    }
    case "rm": {
      const state = loadState();
      let status = 0;
      for (const ref of targets(rest)) {
        if (!findContainer(state, ref)) {
          status = noSuchContainer(ref);
          continue;
        }
        state.containers = state.containers.filter(
          (c) => c.name !== ref && c.id !== ref,
        );
      }
      saveState(state);
      return status;
    }
    default:
      return 0;
  }
}

function devcontainer(sub, rest) {
  switch (sub) {
    case "--version":
      console.log("0.0.0-fake");
      return 0;
    case "up":
      return up(rest);
    default:
      return 0;
  }
}

/** Creates, or starts, the container described by the workspace's devcontainer.json. */
function up(rest) {
  const folderArg = flagValue(rest, "--workspace-folder");
  if (!folderArg) {
    console.error("--workspace-folder is required");
    return 1;
  }
  const folder = resolve(folderArg);
  const configPath = join(folder, ".devcontainer", "devcontainer.json");
  if (!existsSync(configPath)) {
    console.error(`no devcontainer.json at ${configPath}`);
    return 1;
  }
  // devcontainer.json is JSONC; drop whole-line comments before parsing.
  const config = JSON.parse(
    readFileSync(configPath, "utf8").replace(/^\s*\/\/.*$/gm, ""),
  );
  const runArgs = Array.isArray(config.runArgs) ? config.runArgs : [];
  const name = flagValue(runArgs, "--name") ?? config.name ?? basename(folder);
  const labels = {};
  for (let i = 0; i < runArgs.length; i++) {
    if (runArgs[i] !== "--label" || runArgs[i + 1] === undefined) continue;
    const expr = runArgs[i + 1];
    const eq = expr.indexOf("=");
    if (eq < 0) labels[expr] = "";
    else labels[expr.slice(0, eq)] = expr.slice(eq + 1);
  }

  const state = loadState();
  let container = state.containers.find((c) => c.name === name);
  if (container && rest.includes("--remove-existing-container")) {
    state.containers = state.containers.filter((c) => c !== container);
    container = undefined;
  }
  if (container) {
    container.running = true;
  } else {
    container = {
      id: randomBytes(6).toString("hex"),
      name,
      labels,
      running: true,
    };
    state.containers.push(container);
  }
  saveState(state);
  console.log(
    JSON.stringify({ outcome: "success", containerId: container.id }),
  );
  return 0;
}

const handlers = { docker, devcontainer };
if (!(tool in handlers)) {
  console.error(`unknown tool: ${tool}`);
  process.exit(2);
}
process.exitCode = handlers[tool](args[0], args.slice(1));
