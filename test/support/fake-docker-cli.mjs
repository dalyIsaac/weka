#!/usr/bin/env node
// Fake `docker`, `devcontainer`, `code` and `gh` CLIs for the end-to-end tests, so they run
// without a Docker daemon on Linux, macOS and Windows.
//
// Usage: node fake-docker-cli.mjs <docker|devcontainer|code|gh> <args...>
//
// Environment:
//   WEKA_FAKE_DOCKER_DIR   Directory for calls.jsonl and state.json. Created if
//                          missing. Required: exits 2 when unset.
//   WEKA_FAKE_DOCKER_DOWN  "1" makes every `docker` subcommand except
//                          `--version`, and `devcontainer up`, `build` and
//                          `exec`, fail as if the daemon is not running.
//   WEKA_FAKE_FAIL         "<tool>:<command>", e.g. "devcontainer:up",
//                          "docker:compose build" or "docker:image inspect".
//                          The command is one word, or two for `compose`,
//                          `image`, `container`, `volume` and `network`. Options before the compose
//                          subcommand are skipped. A matching call prints
//                          "fake failure" and exits 1.
//   WEKA_FAKE_IMAGE_WENT   How many times `docker image ls` fails in this folder,
//                          as when an image goes while it lists them.
//   WEKA_FAKE_IMAGE_VERSION  The version a pull fetches. Default "1". It is part
//                          of the pulled image's layers.
//   WEKA_FAKE_BUILD_TIME   When a build's steps run. It is part of the last layer
//                          that a build makes, unless the build fixes its times.
//                          A new value stands for a lost build cache.
//   WEKA_FAKE_CLASSIC_STORE  "1" makes the engine one without the containerd
//                          image store, which can't fix the times.
//   WEKA_FAKE_PODMAN       "1" prints what Podman does where weka reads something
//                          that differs: the `host` in `info`, the keys of
//                          `network inspect`, and localhost/ before the names of built images. It
//                          also has no containerd image store, and `--version`
//                          says "docker", as when it is installed as docker.
//   WEKA_FAKE_ROOTFUL      "1" makes `docker info` say that Podman runs as root.
//   WEKA_FAKE_EXEC         What the command given to `docker exec` or `devcontainer exec` does, as
//                          JSON: {"status","stdout","stderr","stdin","env"}. All
//                          are optional. `"stdin": true` copies stdin to stdout
//                          first, "env" names a variable of this process to
//                          print the value of, and "inside" names one that the
//                          command would see in the container.
//                          `"kill": true` ends the fake with SIGKILL.
//   WEKA_FAKE_NO_LOGIN     "1" when nobody has logged in to Claude Code in a container.
//   WEKA_FAKE_NO_IPTABLES  "1" when the container can't get network rules.
//   WEKA_FAKE_UNKNOWN_HOSTS  The allowed hosts that have no address, one on each line.
//   WEKA_FAKE_GH_TOKEN     What `gh auth token` prints. It fails without it.
//   WEKA_FAKE_HARNESS_FILE  What a harness's JSON file has in the container.
//
// Commands:
//   docker --version | info
//   docker ps [-a] [-q] [--filter label=k[=v]]...
//                          Prints names, or ids with -q.
//   docker exec -i -u <user> <id> <cmd>...
//                          As `devcontainer exec`, below.
//   docker buildx version | bake -f -
//   docker inspect | container inspect <name or id>...
//   docker image inspect <ref or id>...
//   docker pull <ref>
//   docker stop | start | rm [-v] <name or id>...
//   docker exec [-u <user>] <id> <cmd>...
//                          Runs nothing, and succeeds.
//   docker cp <path> <id>:<path>
//                          Copies to copied/<number> in WEKA_FAKE_DOCKER_DIR.
//   docker volume create [--label k=v] <name>
//   docker volume | network ls [-q] [--filter label=k[=v]]...
//   docker volume | network inspect | rm <name or id>...
// COMPOSE_PROJECT_NAME beats a Compose file's `name`, as with the real tools.
//   docker compose [-f <file>]... [-p <name>] [--profile <p>]...
//       config [--format json] | build [--pull] [service...] |
//       pull [--ignore-buildable] [service...]
//   devcontainer --version
//   devcontainer build --workspace-folder <dir> [--image-name <name>]
//   devcontainer up --workspace-folder <dir> [--remove-existing-container]
//   devcontainer exec --container-id <id> [--workspace-folder <dir>] [--] <cmd>...
//                          Fails unless the container exists and is running. The
//                          command is only recorded, not run.
//   code <args...>         Only recorded.
// Unknown subcommands exit 0 silently.
//
// inspect, stop, start and rm exit 1 for a name or id that does not exist.
//
// Each invocation is appended to calls.jsonl as {"tool","args","cwd"}, and for
// `code` also {"project"}: its COMPOSE_PROJECT_NAME, and {"claudeToken"}:
// whether it got a CLAUDE_CODE_OAUTH_TOKEN.
// state.json is {"containers":[...],"images":{<ref>:{"id","layers","config"}},
// "volumes":{<name>:{"labels"}},"networks":{<name>:{"id","labels"}}}.
// A container is {"id","name","labels","running","image","ports","config",
// "mounts"}: `mounts` are the names of its volumes,
// `ports` are host ports, and `config` is devcontainer.json as it was when the
// container was created. `env` is what its containerEnv gave then, and
// `lifecycleEnv` what the last `up` gave the lifecycle commands. `up` only starts a container that already exists.
// A postCreateCommand of "exit 1" fails `up` when it creates the container, and
// isn't run again. Others are ignored.
//
// A build's layers are the layers of the Dockerfile's FROM images, then a hash
// of the Dockerfile and the build context. Its id is new on every build. A FROM
// image that is already present is reused. `compose build --pull` builds on the
// registry's version without moving the local tag; only `docker pull` moves it. `--profile "*"`
// enables every profile.
//
// `up` makes a Compose project's networks and volumes as Compose does: named
// <project>_<key>, or as their own `name` says, and not at all when `external`.
// A recreated side service keeps its anonymous volumes, and `rm -v` then leaves
// them behind. A volume that a container mounts can't be removed.
//
// Compose files must be JSON, except weka.compose.override.yml, which must have
// the layout weka generates.

import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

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
  `${JSON.stringify({ tool, args, cwd: process.cwd(), ...(tool === "code" && { project: process.env.COMPOSE_PROJECT_NAME, claudeToken: Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN) }) })}\n`,
);

const PODMAN = process.env.WEKA_FAKE_PODMAN === "1";

const OVERRIDE_FILE = "weka.compose.override.yml";

/** Compose options that come before the subcommand and take a value. */
const COMPOSE_VALUE_FLAGS = new Set([
  "-f",
  "--file",
  "-p",
  "--project-name",
  "--profile",
  "--project-directory",
  "--env-file",
  "--ansi",
  "--progress",
  "--parallel",
]);

/**
 * Splits the arguments after `compose` into the options before the subcommand,
 * the subcommand and the rest.
 */
function parseCompose(list) {
  const options = { files: [], profiles: [] };
  let i = 0;
  for (; i < list.length && list[i].startsWith("-"); i++) {
    const [flag, inline] = list[i].split(/=(.*)/s);
    if (!COMPOSE_VALUE_FLAGS.has(flag)) continue;
    const value = inline ?? list[++i];
    if (flag === "-f" || flag === "--file") options.files.push(value);
    if (flag === "-p" || flag === "--project-name") options.name = value;
    if (flag === "--profile") options.profiles.push(value);
    if (flag === "--project-directory") options.directory = value;
  }
  return { options, sub: list[i], rest: list.slice(i + 1) };
}

/** The values WEKA_FAKE_FAIL can take for this call. */
function failureKeys() {
  const keys = [`${tool}:${args[0]}`];
  if (tool === "docker") {
    // Without network rules, weka does nothing else (see WEKA_FAKE_NO_IPTABLES).
    if (args.includes("--privileged")) return [];
    if (args[0] === "compose") {
      keys.push(`docker:compose ${parseCompose(args.slice(1)).sub}`);
    } else if (
      ["image", "container", "volume", "network", "buildx"].includes(args[0])
    ) {
      keys.push(`docker:${args[0]} ${args[1]}`);
    }
  }
  return keys;
}

/** True when the fake daemon is down for this call. */
function daemonIsDown(name, sub) {
  if (process.env.WEKA_FAKE_DOCKER_DOWN !== "1") return false;
  if (name === "docker") return sub !== "--version";
  return (
    name === "devcontainer" &&
    ["up", "build", "exec", "run-user-commands"].includes(sub)
  );
}

if (daemonIsDown(tool, args[0])) {
  console.error("Cannot connect to the Docker daemon");
  process.exit(1);
}

if (failureKeys().includes(process.env.WEKA_FAKE_FAIL)) {
  console.error("fake failure");
  process.exit(1);
}

if (failureKeys().includes("docker:image ls")) {
  // This call is recorded too.
  const listings =
    readFileSync(callsFile, "utf8").split('"image","ls"').length - 1;
  if (listings <= Number(process.env.WEKA_FAKE_IMAGE_WENT ?? 0)) {
    console.error(
      `Error response from daemon: rpc error: code = NotFound desc = content digest sha256:${"0".repeat(64)}: not found`,
    );
    process.exit(1);
  }
}

function loadState() {
  const empty = { containers: [], images: {}, volumes: {}, networks: {} };
  if (!existsSync(stateFile)) return empty;
  return { ...empty, ...JSON.parse(readFileSync(stateFile, "utf8")) };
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

/** Every value of `flag` in `list`, given as `flag value` or `flag=value`. */
function flagValues(list, flag) {
  const values = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i] === flag && list[i + 1] !== undefined) values.push(list[++i]);
    else if (list[i].startsWith(`${flag}=`)) {
      values.push(list[i].slice(flag.length + 1));
    }
  }
  return values;
}

function sha256(...parts) {
  const hash = createHash("sha256");
  for (const part of parts) {
    // The length keeps ("ab","c") and ("a","bc") apart.
    hash.update(`${Buffer.byteLength(part)}:`).update(part);
  }
  return `sha256:${hash.digest("hex")}`;
}

/** `name:latest` for a reference without a tag or digest, and without Podman's localhost/. */
function normaliseRef(reference) {
  const ref = reference.replace(/^localhost\//, "");
  const last = ref.slice(ref.lastIndexOf("/") + 1);
  return ref.includes("@") || last.includes(":") ? ref : `${ref}:latest`;
}

/** The key in state.images for this reference, or undefined. */
function imageKey(state, ref) {
  return Object.keys(state.images).find(
    (key) => normaliseRef(key) === normaliseRef(ref),
  );
}

/** The current version of `ref` in the registry. */
function fetchImage(ref) {
  const layers = [
    sha256(
      "pull",
      normaliseRef(ref),
      process.env.WEKA_FAKE_IMAGE_VERSION ?? "1",
    ),
  ];
  return { id: sha256(...layers), layers, config: { Labels: {} } };
}

/** Fetches the current version of `ref` into the state, and returns it. */
function pullImage(state, ref) {
  const image = fetchImage(ref);
  state.images[imageKey(state, ref) ?? ref] = image;
  return image;
}

/** The image for `ref`, pulled when it isn't present. */
function ensureImage(state, ref) {
  const key = imageKey(state, ref);
  return key === undefined ? pullImage(state, ref) : state.images[key];
}

/** The images that a Dockerfile's FROM lines name, leaving out its own stages. */
function baseImages(dockerfile) {
  const stages = new Set(["scratch"]);
  const bases = [];
  const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/gim;
  for (const [, ref, stage] of dockerfile.matchAll(from)) {
    if (!stages.has(ref) && !ref.includes("$")) bases.push(ref);
    if (stage) stages.add(stage);
  }
  return bases;
}

/**
 * The relative path and content of each file in a build context, in a fixed
 * order. Leaves out .git and the files weka generates.
 */
function contextParts(root, current = root) {
  const parts = [];
  const entries = readdirSync(current, { withFileTypes: true });
  for (const entry of entries.toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(current, entry.name);
    const generated =
      entry.name === OVERRIDE_FILE ||
      (entry.name === "devcontainer.json" &&
        basename(current) === ".devcontainer");
    if (entry.name === ".git" || generated) continue;
    if (entry.isDirectory()) parts.push(...contextParts(root, path));
    else if (entry.isFile()) {
      parts.push(
        relative(root, path).replaceAll("\\", "/"),
        readFileSync(path),
      );
    }
  }
  return parts;
}

/**
 * Builds `ref` from a Dockerfile and context folder. With `pull`, the build uses
 * the registry's FROM images but, as in BuildKit, leaves the local tags alone.
 */
function buildImage(
  state,
  ref,
  context,
  dockerfile,
  { pull = false, inline, fixedTimes = false } = {},
) {
  const content =
    inline === undefined
      ? readFileSync(resolve(context, dockerfile ?? "Dockerfile"))
      : Buffer.from(inline);
  const layers = baseImages(content.toString("utf8")).flatMap(
    (base) => (pull ? fetchImage(base) : ensureImage(state, base)).layers,
  );
  const time = fixedTimes ? "" : (process.env.WEKA_FAKE_BUILD_TIME ?? "");
  layers.push(sha256(content, time, ...contextParts(context)));
  tagBuilt(state, ref, layers);
}

/** Stores a build's result. Real Docker gives even a fully cached build a new id. */
function tagBuilt(state, ref, layers) {
  state.images[imageKey(state, ref) ?? ref] = {
    id: `sha256:${randomBytes(32).toString("hex")}`,
    layers,
    config: { Labels: {} },
    built: true,
  };
}

/** The override's top-level volumes, which have the same fixed layout. */
function parseOverrideVolumes(text) {
  const volumes = {};
  const entry = /^ {2}(".*"):\n {4}name: (".*")\n {4}external: true$/gm;
  for (const [, key, name] of text.matchAll(entry)) {
    volumes[JSON.parse(key)] = { name: JSON.parse(name), external: true };
  }
  return volumes;
}

/**
 * Reads a line inside a service of weka's Compose override into `service`.
 * Returns the section that the line is in, or undefined when it has another form.
 */
function readServiceLine(service, section, line) {
  const header = /^ {4}(labels|ports|volumes|security_opt|cap_drop):$/.exec(
    line,
  );
  if (header) {
    service[header[1]] = header[1] === "labels" ? {} : [];
    return header[1];
  }
  const label = /^ {6}("(?:[^"\\]|\\.)*"): (".*")$/.exec(line);
  if (section === "labels" && label) {
    service.labels[JSON.parse(label[1])] = JSON.parse(label[2]);
    return section;
  }
  const item = /^ {6}- (".*")$/.exec(line);
  if (!section || !item) return undefined;
  service[section].push(JSON.parse(item[1]));
  return section;
}

/**
 * Parses weka's Compose override. It has a fixed layout with JSON-quoted
 * scalars, so this reads it line by line.
 */
function parseOverride(text) {
  const [head, tail = ""] = text.split(/^volumes:$/m);
  const model = { services: {}, volumes: parseOverrideVolumes(tail) };
  let service;
  let section;
  for (const line of head.split(/\r?\n/)) {
    let match;
    if (line === "" || line === "services:") continue;
    if ((match = /^(?:| {4})(name|userns_mode): (".*")$/.exec(line))) {
      const owner = { name: model, userns_mode: service }[match[1]];
      owner[match[1]] = JSON.parse(match[2]);
    } else if ((match = /^ {2}(".*"):$/.exec(line))) {
      service = model.services[JSON.parse(match[1])] = {};
    } else {
      section = service && readServiceLine(service, section, line);
      if (!section) throw new Error(`unexpected line: ${line}`);
    }
  }
  return model;
}

/** Reads one Compose file, or throws an error that names it. */
function readComposeFile(path) {
  if (!existsSync(path)) {
    throw new Error(`open ${path}: no such file or directory`);
  }
  try {
    const text = readFileSync(path, "utf8");
    return basename(path) === OVERRIDE_FILE
      ? parseOverride(text)
      : JSON.parse(text);
  } catch (error) {
    throw new Error(`failed to parse ${path}: ${error.message}`, {
      cause: error,
    });
  }
}

/** `k=v` entries as an object. */
function keyValues(entries) {
  return Object.fromEntries(
    entries.map((expr) => {
      const eq = expr.indexOf("=");
      return eq < 0 ? [expr, ""] : [expr.slice(0, eq), expr.slice(eq + 1)];
    }),
  );
}

/** A Compose port, in the short or long form, as `compose config` prints it. */
function normalisePort(port) {
  if (typeof port === "object") {
    return { mode: "ingress", protocol: "tcp", ...port };
  }
  const [mapping, protocol = "tcp"] = String(port).split("/");
  const parts = mapping.split(":");
  const target = Number(parts.pop());
  const published = parts.pop();
  const hostIp = parts.join(":");
  return {
    mode: "ingress",
    ...(hostIp && { host_ip: hostIp }),
    target,
    ...(published && { published }),
    protocol,
  };
}

/** Puts one file's service on top of the same service from the files before it. */
function mergeService(base, extra, directory) {
  const merged = { ...base, ...extra };
  for (const key of ["ports", "volumes"]) {
    if (!base[key] && !extra[key]) continue;
    const all = [...(base[key] ?? []), ...(extra[key] ?? [])].map((entry) =>
      key === "ports" ? normalisePort(entry) : entry,
    );
    merged[key] = [
      ...new Map(all.map((entry) => [JSON.stringify(entry), entry])).values(),
    ];
  }
  if (extra.labels) {
    const labels = Array.isArray(extra.labels)
      ? keyValues(extra.labels)
      : extra.labels;
    merged.labels = { ...base.labels, ...labels };
  }
  if (extra.build) {
    const spec =
      typeof extra.build === "string" ? { context: extra.build } : extra.build;
    merged.build = { ...base.build, ...spec };
    merged.build.context = resolve(directory, merged.build.context ?? ".");
  }
  return merged;
}

/**
 * Merges Compose files, given relative to `cwd`. Paths inside them resolve
 * against the first file's folder, as real Compose does.
 */
function loadCompose(options, cwd = process.cwd()) {
  const paths = options.files.map((file) => resolve(cwd, file));
  if (paths.length === 0) throw new Error("no configuration file provided");
  const directory = resolve(cwd, options.directory ?? dirname(paths[0]));
  let name;
  const services = {};
  const volumes = {};
  const networks = {};
  for (const path of paths) {
    const model = readComposeFile(path);
    name = model.name ?? name;
    Object.assign(volumes, model.volumes);
    Object.assign(networks, model.networks);
    for (const [key, service] of Object.entries(model.services ?? {})) {
      services[key] = mergeService(services[key] ?? {}, service, directory);
    }
  }
  for (const [key, service] of Object.entries(services)) {
    const enabled =
      !service.profiles?.length ||
      options.profiles.includes("*") ||
      service.profiles.some((p) => options.profiles.includes(p));
    if (!enabled) delete services[key];
  }
  name =
    options.name ??
    (process.env.COMPOSE_PROJECT_NAME || name) ??
    basename(directory)
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "");
  return { name, services, volumes, networks };
}

/** The image a service runs: its `image`, or the name Compose gives its build. */
function serviceImage(model, key) {
  const service = model.services[key];
  return service.image ?? (service.build ? `${model.name}-${key}` : "");
}

function buildService(state, model, key, ref, options) {
  const {
    context,
    dockerfile,
    dockerfile_inline: inline,
  } = model.services[key].build;
  buildImage(state, ref, context, dockerfile, { ...options, inline });
}

/** Whether a build with this `--output` value fixes the times in its layers. */
function fixesTimes(output) {
  return (
    process.env.SOURCE_DATE_EPOCH !== undefined &&
    (output ?? "").includes("rewrite-timestamp=true")
  );
}

/** The bake file for a Compose project's builds. */
function printBake(model) {
  const target = {};
  for (const [key, service] of Object.entries(model.services)) {
    if (!service.build) continue;
    const { context, dockerfile, dockerfile_inline: inline } = service.build;
    target[key] = {
      context,
      dockerfile,
      ...(inline !== undefined && { "dockerfile-inline": inline }),
      tags: [serviceImage(model, key)],
      output: ["type=docker"],
    };
  }
  console.log(JSON.stringify({ target }, null, 2));
  return 0;
}

function buildx([sub]) {
  if (sub === "version") {
    console.log("github.com/docker/buildx v0.0.0-fake");
  }
  if (sub !== "bake") return 0;
  const bake = JSON.parse(readFileSync(0, "utf8"));
  const state = loadState();
  for (const target of Object.values(bake.target)) {
    for (const tag of target.tags) {
      buildImage(state, tag, target.context, target.dockerfile, {
        inline: target["dockerfile-inline"],
        fixedTimes: fixesTimes(target.output[0]),
      });
    }
  }
  saveState(state);
  return 0;
}

function compose(list) {
  const { options, sub, rest } = parseCompose(list);
  if (sub !== "config" && sub !== "build" && sub !== "pull") return 0;
  const model = loadCompose(options);
  if (sub === "config") {
    console.log(JSON.stringify(model, null, 2));
    return 0;
  }
  if (rest.includes("--print")) return printBake(model);
  const wanted = rest.filter((arg) => !arg.startsWith("-"));
  const state = loadState();
  for (const [key, service] of Object.entries(model.services)) {
    if (wanted.length > 0 && !wanted.includes(key)) continue;
    if (sub === "build") {
      if (!service.build) continue;
      buildService(state, model, key, serviceImage(model, key), {
        pull: rest.includes("--pull"),
      });
    } else if (
      service.image &&
      !(service.build && rest.includes("--ignore-buildable"))
    ) {
      pullImage(state, service.image);
    }
  }
  saveState(state);
  return 0;
}

/** Options of inspect and pull that take a value. */
const INSPECT_VALUE_FLAGS = new Set(["-f", "--format", "--type", "--platform"]);

/** The positional arguments of inspect and pull. */
function refs(rest) {
  return rest.filter(
    (arg, i) => !arg.startsWith("-") && !INSPECT_VALUE_FLAGS.has(rest[i - 1]),
  );
}

/**
 * Prints a JSON array with what `find` returns for each ref, and an error for
 * each one it returns undefined for.
 */
function inspect(rest, find, missing) {
  const found = [];
  let status = 0;
  for (const ref of refs(rest)) {
    const item = find(ref);
    if (item) found.push(item);
    else {
      console.error(`Error response from daemon: ${missing}: ${ref}`);
      status = 1;
    }
  }
  console.log(JSON.stringify(found, null, 2));
  return status;
}

function inspectContainers(rest) {
  const state = loadState();
  return inspect(
    rest,
    (ref) => {
      const c = findContainer(state, ref.replace(/^\//, ""));
      return (
        c && {
          Id: c.id,
          Name: `/${c.name}`,
          State: {
            Running: c.running,
            Status: c.running ? "running" : "exited",
          },
          Config: { Labels: c.labels, Image: c.image },
          Mounts: (c.mounts ?? []).map((Name) => ({ Type: "volume", Name })),
        }
      );
    },
    "No such container",
  );
}

function inspectImages(rest) {
  const state = loadState();
  return inspect(
    rest,
    (ref) => {
      const image =
        state.images[imageKey(state, ref)] ??
        Object.values(state.images).find((i) => i.id === ref);
      return (
        image && {
          Id: image.id,
          RootFS: { Type: "layers", Layers: image.layers },
          Config: image.config,
        }
      );
    },
    "No such image",
  );
}

/** `docker image`: ls, inspect and rm. As in Docker, one that a container uses can't be removed. */
function images([sub, ...rest]) {
  if (sub === "inspect") return inspectImages(rest);
  const state = loadState();
  if (sub === "ls") {
    for (const [ref, { built }] of Object.entries(state.images)) {
      console.log(`${PODMAN && built ? "localhost/" : ""}${normaliseRef(ref)}`);
    }
  }
  return sub === "rm" ? removeImages(state, targets(rest)) : 0;
}

function removeImages(state, names) {
  let status = 0;
  for (const ref of names) {
    const key = imageKey(state, ref);
    const used = state.containers.some(
      (c) => normaliseRef(c.image) === normaliseRef(ref),
    );
    if (key === undefined || used) {
      console.error(
        `Error response from daemon: ${used ? "image is in use" : "No such image"}: ${ref}`,
      );
      status = 1;
    } else delete state.images[key];
  }
  saveState(state);
  return status;
}

function ps(rest) {
  const all = rest.includes("-a") || rest.includes("--all");
  const labelFilters = flagValues(rest, "--filter")
    .filter((filter) => filter.startsWith("label="))
    .map((filter) => filter.slice("label=".length));
  for (const c of loadState().containers) {
    if (!all && !c.running) continue;
    if (!labelFilters.every((expr) => matchesLabel(c.labels, expr))) continue;
    console.log(rest.includes("-q") ? c.id : c.name);
  }
  return 0;
}

/** `docker volume create`. Docker keeps a volume that is there already, and Podman fails. */
function createVolume(rest) {
  const state = loadState();
  const name = rest.at(-1);
  if (PODMAN && name in state.volumes) {
    console.error(
      `Error: volume with name ${name} already exists: volume already exists`,
    );
    return 125;
  }
  state.volumes[name] ??= { labels: keyValues(flagValues(rest, "--label")) };
  saveState(state);
  console.log(name);
  return 0;
}

/** Removes the volumes or networks in `names`, except volumes in use. */
function removeItems(state, kind, names, find) {
  let status = 0;
  for (const ref of names) {
    const name = find(ref);
    const used =
      kind === "volume" &&
      state.containers.some((c) => c.mounts?.includes(name));
    if (name === undefined || used) {
      console.error(
        `Error response from daemon: ${used ? `${kind} is in use` : `no such ${kind}`}: ${ref}`,
      );
      status = 1;
    } else delete state[`${kind}s`][name];
  }
  saveState(state);
  return status;
}

/** `docker volume` and `docker network`: ls, inspect and rm. */
function resource(kind, [sub, ...rest]) {
  const state = loadState();
  const items = state[`${kind}s`];
  const find = (ref) =>
    Object.keys(items).find((name) => name === ref || items[name].id === ref);
  if (sub === "ls") {
    const filters = flagValues(rest, "--filter").map((filter) =>
      filter.slice("label=".length),
    );
    for (const [name, item] of Object.entries(items)) {
      if (filters.every((expr) => matchesLabel(item.labels, expr))) {
        console.log(item.id ?? name);
      }
    }
    return 0;
  }
  if (sub === "inspect") {
    return inspect(
      rest,
      (ref) => {
        const name = find(ref);
        if (!name) return undefined;
        const { id, labels } = items[name];
        if (PODMAN && kind === "network") return { name, id, labels };
        return { Name: name, Labels: labels, ...(id && { Id: id }) };
      },
      `No such ${kind}`,
    );
  }
  return sub === "rm" ? removeItems(state, kind, targets(rest), find) : 0;
}

function info(format) {
  if (format === "{{json .}}") {
    console.log(
      PODMAN ? '{"host":{},"store":{}}' : '{"ServerVersion":"0.0.0-fake"}',
    );
  } else if (format?.includes("DriverStatus")) {
    console.log(
      PODMAN || process.env.WEKA_FAKE_CLASSIC_STORE === "1"
        ? '[["Backing Filesystem","extfs"]]'
        : '[["driver-type","io.containerd.snapshotter.v1"]]',
    );
  } else if (format?.includes("Rootless")) {
    console.log(String(process.env.WEKA_FAKE_ROOTFUL !== "1"));
  } else if (format !== undefined) console.log("linux 0.0.0-fake");
  return 0;
}

/** Stands in for the scripts that set up VS Code's terminals, history and harnesses in a container. */
function dockerExec(rest) {
  // A script on stdin, after `-i -u <user>`.
  const script = rest[0] === "-i" ? readFileSync(0, "utf8") : "";
  if (rest.includes("--privileged")) {
    if (process.env.WEKA_FAKE_NO_IPTABLES !== "1") {
      console.log(process.env.WEKA_FAKE_UNKNOWN_HOSTS ?? "");
      return 0;
    }
    console.error("no iptables");
    return 1;
  }
  // Kept for the tests to look at.
  if (script !== "") {
    appendFileSync(
      join(dir, "scripts.jsonl"),
      `${JSON.stringify({ args: rest, input: script })}\n`,
    );
  }
  if (script.includes("add_to_bash"))
    return execInside(rest[3], { input: script });
  const runs = (text) => [script, ...rest].some((arg) => arg.includes(text));
  if (runs("$(id -u):")) console.log("1000:1000");
  else if (runs("id -u")) console.log("1000");
  if (runs("stat -c %u:%g")) console.log("1000:1000");
  if (runs("cat ")) {
    process.stdout.write(process.env.WEKA_FAKE_HARNESS_FILE ?? "");
  }
  const loggedOut = process.env.WEKA_FAKE_NO_LOGIN === "1";
  return loggedOut && runs("/.credentials.json") ? 1 : 0;
}

/** Keeps each copy in a numbered folder, for the tests to look at. */
function dockerCp([source]) {
  const copies = join(dir, "copied");
  mkdirSync(copies, { recursive: true });
  const number = String(readdirSync(copies).length);
  cpSync(source, join(copies, number), { recursive: true });
  return 0;
}

/** `docker --version` */
function version() {
  // Podman installed as docker.exe calls itself docker.
  console.log(`${PODMAN ? "docker" : "Docker"} version 0.0.0-fake`);
  return 0;
}

function pullImages(rest) {
  const state = loadState();
  for (const ref of refs(rest)) {
    pullImage(state, ref);
    console.log(ref);
  }
  saveState(state);
  return 0;
}

/** `docker start` and `docker stop` */
function setRunning(rest, running) {
  const state = loadState();
  let status = 0;
  for (const ref of targets(rest)) {
    const container = findContainer(state, ref);
    if (container) container.running = running;
    else status = noSuchContainer(ref);
  }
  saveState(state);
  return status;
}

/** Removes the anonymous volumes of a container, except those carried over from an older one. */
function removeAnonymousVolumes(state, container) {
  if (container.carried) return;
  for (const name of container.mounts ?? []) {
    if (ANONYMOUS_LABEL in (state.volumes[name]?.labels ?? {})) {
      delete state.volumes[name];
    }
  }
}

/** `docker rm` */
function removeContainers(rest) {
  const state = loadState();
  let status = 0;
  for (const ref of targets(rest)) {
    const container = findContainer(state, ref);
    if (!container) {
      status = noSuchContainer(ref);
      continue;
    }
    if (rest.includes("-v")) removeAnonymousVolumes(state, container);
    state.containers = state.containers.filter(
      (c) => c.name !== ref && c.id !== ref,
    );
  }
  saveState(state);
  return status;
}

const dockerCommands = {
  "--version": version,
  buildx,
  compose,
  container: ([sub, ...rest]) =>
    sub === "inspect" ? inspectContainers(rest) : 0,
  cp: dockerCp,
  exec: dockerExec,
  image: images,
  info: (rest) => info(flagValue(rest, "--format")),
  inspect: inspectContainers,
  network: (rest) => resource("network", rest),
  ps,
  pull: pullImages,
  rm: removeContainers,
  start: (rest) => setRunning(rest, true),
  stop: (rest) => setRunning(rest, false),
  volume: (rest) =>
    rest[0] === "create" ? createVolume(rest) : resource("volume", rest),
};

function docker(sub, rest) {
  return Object.hasOwn(dockerCommands, sub) ? dockerCommands[sub](rest) : 0;
}

function devcontainer(sub, rest) {
  switch (sub) {
    case "--version":
      console.log("0.0.0-fake");
      return 0;
    case "up":
      return up(rest);
    case "build":
      return build(rest);
    case "run-user-commands":
      return runUserCommands(rest);
    case "exec":
      return execInside(flagValue(rest, "--container-id"), {
        added: () => remoteEnv(rest, readWorkspace(rest).config),
      });
    default:
      return 0;
  }
}

/** The workspace named by --workspace-folder, with its devcontainer.json. */
function readWorkspace(rest) {
  const folderArg = flagValue(rest, "--workspace-folder");
  if (!folderArg) throw new Error("--workspace-folder is required");
  const folder = resolve(folderArg);
  const configDir = join(folder, ".devcontainer");
  const configPath = join(configDir, "devcontainer.json");
  if (!existsSync(configPath)) {
    throw new Error(`no devcontainer.json at ${configPath}`);
  }
  // devcontainer.json is JSONC; drop whole-line comments before parsing.
  const config = JSON.parse(
    readFileSync(configPath, "utf8").replace(/^\s*\/\/.*$/gm, ""),
  );
  return { folder, configDir, config };
}

/** The merged Compose model of a config with dockerComposeFile. */
function workspaceCompose({ configDir, config }) {
  const files = [config.dockerComposeFile].flat();
  const model = loadCompose({ files, profiles: [] }, configDir);
  if (!model.services[config.service]) {
    throw new Error(`no service "${config.service}" in the Compose files`);
  }
  return model;
}

/** The Dockerfile and context of a config that builds one, or undefined. */
function dockerfileBuild({ configDir, config }) {
  const file = config.build?.dockerfile ?? config.dockerFile;
  if (file === undefined) return undefined;
  const context = config.build?.context ?? config.context ?? ".";
  return {
    context: resolve(configDir, context),
    dockerfile: resolve(configDir, file),
  };
}

/** Builds, or tags, the image a devcontainer.json describes as `ref`. */
function buildWorkspace(state, workspace, ref, options) {
  const { config } = workspace;
  if (config.dockerComposeFile) {
    const model = workspaceCompose(workspace);
    if (model.services[config.service].build) {
      buildService(state, model, config.service, ref);
    } else {
      const base = ensureImage(state, serviceImage(model, config.service));
      tagBuilt(state, ref, base.layers);
    }
    return;
  }
  const files = dockerfileBuild(workspace);
  if (files) {
    buildImage(state, ref, files.context, files.dockerfile, options);
  } else if (config.image) {
    tagBuilt(state, ref, ensureImage(state, config.image).layers);
  } else tagBuilt(state, ref, []);
}

/** The name the dev container CLI gives an image it builds without --image-name. */
function defaultImageName(folder) {
  return `vsc-${basename(folder).toLowerCase()}-${sha256(folder).slice(7, 19)}`;
}

function build(rest) {
  const workspace = readWorkspace(rest);
  const names = flagValues(rest, "--image-name");
  if (names.length === 0) names.push(defaultImageName(workspace.folder));
  const state = loadState();
  const options = { fixedTimes: fixesTimes(flagValue(rest, "--output")) };
  for (const name of names) buildWorkspace(state, workspace, name, options);
  saveState(state);
  console.log(JSON.stringify({ outcome: "success", imageName: names }));
  return 0;
}

/** The host port of each entry in appPort or a Compose service's ports. */
function hostPorts(ports) {
  return [ports ?? []]
    .flat()
    .map((port) => normalisePort(port))
    .map((port) => Number(port.published ?? port.target));
}

/** Docker's label for a volume that nobody named. */
const ANONYMOUS_LABEL = "com.docker.volume.anonymous";

/** Makes the project's networks and volumes, as `compose up` does before any container. */
function createResources(state, model) {
  const create = (kind, key, spec) => {
    if (spec?.external) return;
    const items = state[`${kind}s`];
    items[spec?.name ?? `${model.name}_${key}`] ??= {
      ...(kind === "network" && { id: randomBytes(32).toString("hex") }),
      labels: {
        "com.docker.compose.project": model.name,
        [`com.docker.compose.${kind}`]: key,
      },
    };
  };
  const networks = { default: null, ...model.networks };
  for (const [key, spec] of Object.entries(networks)) {
    create("network", key, spec);
  }
  for (const [key, spec] of Object.entries(model.volumes)) {
    create("volume", key, spec);
  }
}

/** The volumes a service mounts. A path alone makes an anonymous one. */
function serviceVolumes(state, model, service) {
  return (service.volumes ?? []).flatMap((entry) => {
    const [source, target] = entry.split(":");
    if (target === undefined) {
      const name = randomBytes(32).toString("hex");
      state.volumes[name] = { labels: { [ANONYMOUS_LABEL]: "" } };
      return [name];
    }
    if (!Object.hasOwn(model.volumes, source)) return [];
    const spec = model.volumes[source];
    return [spec?.name ?? `${model.name}_${source}`];
  });
}

/** Replaces `${localEnv:NAME}` and `${localEnv:NAME:default}`, as the real CLI does. */
function resolveEnv(entries) {
  return Object.fromEntries(
    Object.entries(entries ?? {}).map(([name, value]) => [
      name,
      String(value).replace(/\$\{localEnv:([^}]*)\}/g, (_match, reference) => {
        const [host, fallback = ""] = reference.split(":");
        return process.env[host] ?? fallback;
      }),
    ]),
  );
}

/** What `--remote-env` and then the config's remoteEnv set, which wins. */
function remoteEnv(rest, config) {
  const given = rest
    .slice(0, rest.includes("--") ? rest.indexOf("--") : rest.length)
    .filter((arg) => arg.startsWith("--remote-env="))
    .map((arg) => arg.slice("--remote-env=".length));
  return { ...keyValues(given), ...resolveEnv(config.remoteEnv) };
}

/** Adds a new running container to the state. */
function createContainer(state, fields) {
  const container = {
    id: randomBytes(6).toString("hex"),
    running: true,
    ...fields,
  };
  state.containers.push(container);
  return container;
}

/** Starts the container called `name`, removing it instead when `remove` is true. */
function reuseContainer(state, name, remove) {
  const container = state.containers.find((c) => c.name === name);
  if (!container) return undefined;
  if (remove) {
    state.containers = state.containers.filter((c) => c !== container);
    return undefined;
  }
  container.running = true;
  return container;
}

/** Builds or pulls the image of a Compose service, unless it is already there. */
function ensureServiceImage(state, model, key, image) {
  if (!image || imageKey(state, image) !== undefined) return;
  if (model.services[key].build) buildService(state, model, key, image);
  else pullImage(state, image);
}

/**
 * Creates, or starts, a container per Compose service and returns the dev
 * container. As the dev container CLI does, an existing dev container means
 * `--no-recreate`; without one, a service whose config or image changed is
 * recreated, and the others are kept.
 */
function composeUp(state, workspace, remove) {
  const { config } = workspace;
  const model = workspaceCompose(workspace);
  createResources(state, model);
  let main;
  const mainName = `${model.name}-${config.service}-1`;
  const noRecreate =
    !remove && state.containers.some((c) => c.name === mainName);
  for (const [key, service] of Object.entries(model.services)) {
    const name = `${model.name}-${key}-1`;
    const isMain = key === config.service;
    const image = serviceImage(model, key);
    // The dev container's own config isn't compared: weka removes it to recreate it.
    const hashNow = () =>
      sha256(
        JSON.stringify(service),
        JSON.stringify(state.images[imageKey(state, image)]?.layers ?? []),
      );
    const existing = state.containers.find((c) => c.name === name);
    const stale =
      !noRecreate && !isMain && existing && existing.hash !== hashNow();
    const carried = stale ? existing.mounts : undefined;
    let container = reuseContainer(state, name, (remove && isMain) || stale);
    if (!container) {
      ensureServiceImage(state, model, key, image);
      container = createContainer(state, {
        name,
        labels: {
          ...service.labels,
          "com.docker.compose.project": model.name,
          "com.docker.compose.service": key,
          "com.docker.compose.config-hash": hashNow(),
        },
        image,
        ports: hostPorts(service.ports),
        config,
        mounts: carried ?? serviceVolumes(state, model, service),
        carried: carried !== undefined,
        hash: hashNow(),
      });
    }
    if (isMain) main = container;
  }
  return main;
}

/** Creates, or starts, the single container of a config without Compose. */
function singleUp(state, workspace, remove) {
  const { folder, config } = workspace;
  const runArgs = Array.isArray(config.runArgs) ? config.runArgs : [];
  const name = flagValue(runArgs, "--name") ?? config.name ?? basename(folder);
  const existing = reuseContainer(state, name, remove);
  if (existing) return existing;

  let image = config.image ?? "";
  if (dockerfileBuild(workspace)) {
    image = defaultImageName(folder);
    buildWorkspace(state, workspace, image);
  } else if (image) {
    ensureImage(state, image);
  }
  return createContainer(state, {
    name,
    labels: keyValues(flagValues(runArgs, "--label")),
    image,
    ports: hostPorts(config.appPort),
    config,
  });
}

/** Creates, or starts, what the workspace's devcontainer.json describes. */
function up(rest) {
  const workspace = readWorkspace(rest);
  const remove = rest.includes("--remove-existing-container");
  const state = loadState();
  const before = new Set(state.containers.map((c) => c.id));
  const container = workspace.config.dockerComposeFile
    ? composeUp(state, workspace, remove)
    : singleUp(state, workspace, remove);
  // As the real CLI labels a container it creates, and never one it only starts.
  if (!before.has(container.id)) {
    container.labels["devcontainer.local_folder"] = workspace.folder;
    container.env = resolveEnv(workspace.config.containerEnv);
  }
  saveState(state);
  console.log(
    JSON.stringify({
      outcome: "success",
      containerId: container.id,
      remoteUser: workspace.config.remoteUser ?? "root",
      remoteWorkspaceFolder:
        workspace.config.workspaceFolder ??
        `/workspaces/${basename(workspace.folder)}`,
    }),
  );
  return 0;
}

/** Runs the config's commands in the container, which `up` skips. */
function runUserCommands(rest) {
  const { config } = readWorkspace(rest);
  const state = loadState();
  const container = findContainer(state, flagValue(rest, "--container-id"));
  // The real CLI runs it once per container, even when it fails.
  const first = container.lifecycleEnv === undefined;
  container.lifecycleEnv = { ...container.env, ...remoteEnv(rest, config) };
  saveState(state);
  const failed = first && config.postCreateCommand === "exit 1";
  console.log(
    JSON.stringify(
      failed
        ? { outcome: "error", message: "postCreateCommand failed" }
        : { outcome: "success", result: "done" },
    ),
  );
  return failed ? 1 : 0;
}

/**
 * Stands in for running a command in a container (see WEKA_FAKE_EXEC).
 * `added` returns the variables it gets besides the container's own, and
 * `input` is its stdin when that was read already.
 */
function execInside(id, { added = () => ({}), input } = {}) {
  const container = findContainer(loadState(), id);
  if (!container) return noSuchContainer(id);
  if (!container.running) {
    console.error(`Error response from daemon: container ${id} is not running`);
    return 1;
  }
  const fake = JSON.parse(process.env.WEKA_FAKE_EXEC ?? "{}");
  if (fake.stdin) process.stdout.write(input ?? readFileSync(0));
  process.stdout.write(fake.stdout ?? "");
  if (fake.env) process.stdout.write(process.env[fake.env] ?? "unset");
  if (fake.inside) {
    const env = { ...container.env, ...added() };
    process.stdout.write(env[fake.inside] ?? "unset");
  }
  process.stderr.write(fake.stderr ?? "");
  if (fake.kill) process.kill(process.pid, "SIGKILL");
  return fake.status ?? 0;
}

function code(sub) {
  if (sub === "--version") console.log("0.0.0-fake");
  return 0;
}

/** Only `gh auth token`. */
function gh() {
  const token = process.env.WEKA_FAKE_GH_TOKEN;
  if (!token) return 1;
  console.log(token);
  return 0;
}

const handlers = { docker, devcontainer, code, gh };
if (!(tool in handlers)) {
  console.error(`unknown tool: ${tool}`);
  process.exit(2);
}
try {
  process.exitCode = handlers[tool](args[0], args.slice(1));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
