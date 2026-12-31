import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { VSCODE_AREAS, worktreeColour } from "../src/colour.mts";
import { OWNED_ENV_PATTERN, parseConfigValue } from "../src/config.mts";
import {
  GITDIR_COPY,
  GITFILE_COPY,
  LABEL_CONFIG,
  LABEL_REPO,
  LABEL_WORKTREE,
  composeProjectName,
  configHash,
  containerName,
  containerPath,
  generateDevcontainer,
  podmanOptions,
  renderDevcontainer,
  type GenerateInput,
  type PortMapping,
} from "../src/devcontainer-config.mts";
import { GIT_SETTINGS } from "../src/git-settings.mts";
import { CREDENTIAL_HELPER } from "../src/github.mts";
import { envSuffix } from "../src/env.mts";
import { PERSIST_DIR } from "../src/harnesses.mts";
import { shortHash, slugify } from "../src/names.mts";
import {
  drawConflictingRunArgs,
  drawDevcontainer,
  drawRunArgs,
  portName,
  unsafeName,
} from "./support/generators.mts";
import { pickSlugs } from "./support/slugs.mts";

const REPOS = ["/home/a/repo", "/home/b/repo", "C:\\work\\repo"];
const SERVICES = ["app", "on", "my app", "a:b"];
const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]*$/;

function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new TypeError("expected a value");
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError("expected an object");
  return value;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new TypeError("expected an array of strings");
  }
  return value;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) && Object.values(value).every((v) => typeof v === "string")
  );
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isStringRecord(value))
    throw new TypeError("expected an object of strings");
  return value;
}

/** containerEnv without GIT_CONFIG_* entries. */
function withoutGitConfig(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !key.startsWith("GIT_CONFIG_")),
  );
}

function withoutHarnessFields(
  devcontainer: Record<string, unknown>,
): Record<string, unknown> {
  return { ...devcontainer, mounts: undefined, remoteEnv: undefined };
}

/** The settings containerEnv passes to git, in order. Fails on a gap in the numbering. */
function gitSettings(env: Record<string, string>): [string, string][] {
  const count = Number(env["GIT_CONFIG_COUNT"] ?? 0);
  return Array.from({ length: count }, (_, i) => [
    defined(env[`GIT_CONFIG_KEY_${i}`]),
    defined(env[`GIT_CONFIG_VALUE_${i}`]),
  ]);
}

/** Adds the user's own GIT_CONFIG_* settings, with the count as a string or a number. */
function drawGitConfig(
  tc: hegel.TestCase,
  devcontainer: Record<string, unknown>,
): void {
  const count = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
  const env: Record<string, unknown> = {
    ...record(devcontainer["containerEnv"] ?? {}),
    GIT_CONFIG_COUNT: tc.draw(gs.booleans()) ? count : String(count),
  };
  for (let i = 0; i < count; i++) {
    env[`GIT_CONFIG_KEY_${i}`] = `user.key${i}`;
    env[`GIT_CONFIG_VALUE_${i}`] = `value${i}`;
  }
  devcontainer["containerEnv"] = env;
}

/** Whether a devcontainer section names a Compose file the way Compose accepts it. */
function declaresCompose(section: Record<string, unknown>): boolean {
  const files = section["dockerComposeFile"];
  return (
    typeof files === "string" ||
    (Array.isArray(files) && files.every((f) => typeof f === "string"))
  );
}

function drawPorts(tc: hegel.TestCase): Record<string, PortMapping> {
  const names = tc.draw(
    gs.arrays(portName(), { maxSize: 4, uniqueBy: (n: string) => n }),
  );
  return Object.fromEntries(
    names.map((name, i) => [
      name,
      {
        container: tc.draw(gs.integers({ minValue: 1, maxValue: 65535 })),
        host: 20000 + i,
      },
    ]),
  );
}

const COLOURS = "workbench.colorCustomizations";
const COLOUR_PATH = ["customizations", "vscode", "settings", COLOURS];

/** Customizations with colours of the user's own, or something else on the way to them. */
function drawCustomizations(tc: hegel.TestCase): unknown {
  const key = gs.sampledFrom([
    ...VSCODE_AREAS.flatMap((area) => [area.background, ...area.foregrounds]),
    "editor.background",
  ]);
  const colours = (): Record<string, unknown> =>
    Object.fromEntries(
      tc
        .draw(gs.arrays(key, { maxSize: 3 }))
        .map((name) => [name, tc.draw(gs.sampledFrom(["#123456", null]))]),
    );
  let value: unknown = colours();
  if (tc.draw(gs.booleans())) {
    value = { ...colours(), "[Some Theme]": colours(), "[Odd]": "text" };
  }
  // The keys around it, from the inside out.
  for (const name of COLOUR_PATH.slice(1).toReversed()) {
    const kind = tc.draw(gs.integers({ minValue: 0, maxValue: 9 }));
    if (kind === 0) value = tc.draw(gs.sampledFrom([null, "text", 5, [1]]));
    value = { other: [name], ...(kind === 1 ? {} : { [name]: value }) };
  }
  return value;
}

/** What is at `path` in `value`: undefined when missing, or "blocked" by something that isn't an object. */
function coloursAt(value: unknown, path: string[] = COLOUR_PATH): unknown {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return "blocked";
  const [key, ...rest] = path;
  return key === undefined ? value : coloursAt(value[key], rest);
}

/** `value` without the object at `path`, nor objects on the way that are then empty. */
function withoutColours(value: unknown, path: string[] = COLOUR_PATH): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return undefined;
  if (!isRecord(value) || !(key in value)) return value;
  const { [key]: inner, ...others } = value;
  const left = withoutColours(inner, rest);
  const isEmpty = isRecord(left) && Object.keys(left).length === 0;
  if (left !== undefined && !isEmpty) others[key] = left;
  return others;
}

function drawInput(tc: hegel.TestCase): GenerateInput {
  const devcontainer = drawDevcontainer(tc);
  // The generator must still win when the section sets a field weka owns.
  if (tc.draw(gs.booleans())) devcontainer["name"] = "mine";
  if (tc.draw(gs.booleans())) devcontainer["workspaceMount"] = "mine";
  if (tc.draw(gs.booleans())) devcontainer["appPort"] = [1234];
  if (tc.draw(gs.booleans())) {
    devcontainer["mounts"] = tc.draw(
      gs.arrays(
        gs.sampledFrom([
          "source=/a,target=/a,type=bind",
          "source=/b,target=/b,type=bind",
        ]),
        {
          maxSize: 4,
        },
      ),
    );
  }
  if (tc.draw(gs.booleans())) devcontainer["runArgs"] = drawRunArgs(tc);
  // A Compose config, or a dockerComposeFile of the wrong shape that must not leak.
  if (tc.draw(gs.booleans())) {
    devcontainer["dockerComposeFile"] = tc.draw(
      gs.sampledFrom<unknown>([
        "compose.yml",
        ["compose.yml", "extra.yml"],
        null,
        5,
        [1],
      ]),
    );
    devcontainer["service"] = tc.draw(gs.sampledFrom(SERVICES));
  }
  if (tc.draw(gs.booleans())) {
    devcontainer["workspaceFolder"] = tc.draw(
      gs.sampledFrom(["/src", "/src/app/"]),
    );
  }
  if (tc.draw(gs.booleans())) drawGitConfig(tc, devcontainer);
  const slug = slugify(tc.draw(unsafeName()));
  const gitCommonDir = tc.draw(
    gs.sampledFrom([
      "/home/a/repo/.git",
      "C:\\work\\repo\\.git",
      "C:/work/repo/.git",
    ]),
  );
  const separator = gitCommonDir.includes("/") ? "/" : "\\";
  const input: GenerateInput = {
    devcontainer,
    repo: tc.draw(gs.sampledFrom(REPOS)),
    worktree: slug,
    worktreePath: `/wt/${slug}`,
    gitCommonDir,
    gitDir: [gitCommonDir, "worktrees", slug].join(separator),
    ports: drawPorts(tc),
  };
  if (tc.draw(gs.booleans())) {
    devcontainer["customizations"] = drawCustomizations(tc);
  }
  if (tc.draw(gs.booleans())) input.configHash = configHash([slug]);
  return input;
}

describe("generateDevcontainer properties", () => {
  it("always sets weka's own fields, whatever the section says", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const { devcontainer: out, composeOverride } =
          generateDevcontainer(input);
        const name = containerName(input.repo, input.worktree);
        assert.equal(out["name"], name);
        // dockerComposeFile is kept only when it's a real Compose reference.
        assert.equal(
          composeOverride !== undefined,
          declaresCompose(record(input.devcontainer)),
        );
        if (composeOverride === undefined) {
          assert.equal("dockerComposeFile" in out, false);
          assert.ok(
            String(out["workspaceMount"]).includes(
              `source=${input.worktreePath},`,
            ),
          );
          const expectedPorts = Object.values(input.ports).map(
            (p) => `127.0.0.1:${p.host}:${p.container}`,
          );
          assert.deepEqual(out["appPort"] ?? [], expectedPorts);
        } else {
          assert.equal("workspaceMount" in out, false);
          assert.equal("appPort" in out, false);
        }
        assert.ok(
          strings(out["mounts"]).includes(
            `source=${input.gitCommonDir},target=${containerPath(input.gitCommonDir)},type=bind`,
          ),
        );
        const env = stringRecord(out["containerEnv"] ?? {});
        for (const [portKey, mapping] of Object.entries(input.ports)) {
          assert.equal(
            env[`WEKA_PORT_${envSuffix(portKey)}`],
            String(mapping.container),
          );
          assert.equal(
            env[`WEKA_HOST_PORT_${envSuffix(portKey)}`],
            String(mapping.host),
          );
        }
        assert.equal(env["WEKA_DEVCONTAINER"], "1");
        // No WEKA_PORT_ or WEKA_HOST_PORT_ key that weka didn't set.
        const wekaKeys = new Set([
          "WEKA_DEVCONTAINER",
          ...Object.keys(input.ports).flatMap((portKey) => [
            `WEKA_PORT_${envSuffix(portKey)}`,
            `WEKA_HOST_PORT_${envSuffix(portKey)}`,
          ]),
        ]);
        for (const key of Object.keys(env)) {
          if (OWNED_ENV_PATTERN.test(key)) {
            assert.ok(wekaKeys.has(key), `stray ${key}`);
          }
        }
      },
      { testCases: 300 },
    );
  });

  it("adds the harnesses' volume and remoteEnv, and changes nothing else", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const own = tc.draw(
          gs.sampledFrom<Record<string, string>>([{}, { A: "own", B: "b" }]),
        );
        input.devcontainer = { ...input.devcontainer, remoteEnv: own };
        const added = { A: "${localEnv:A}", C: "${localEnv:C}" };
        const plain = generateDevcontainer(input);
        const full = generateDevcontainer({
          ...input,
          remoteEnv: added,
          harnessVolume: "vol",
        });
        assert.deepEqual(full.devcontainer["remoteEnv"], { ...added, ...own });
        const mount = `source=vol,target=${PERSIST_DIR},type=volume`;
        const mounts = strings(full.devcontainer["mounts"]);
        const isCompose = plain.composeOverride !== undefined;
        assert.equal(mounts.includes(mount), !isCompose);
        assert.deepEqual(
          mounts.filter((entry) => entry !== mount),
          plain.devcontainer["mounts"],
        );
        if (isCompose) {
          const lines = defined(full.composeOverride).split("\n");
          assert.ok(lines.includes(`      - "weka-harnesses:${PERSIST_DIR}"`));
          assert.deepEqual(lines.slice(-5), [
            "volumes:",
            '  "weka-harnesses":',
            '    name: "vol"',
            "    external: true",
            "",
          ]);
        }
        assert.deepEqual(
          withoutHarnessFields(full.devcontainer),
          withoutHarnessFields(plain.devcontainer),
        );
      },
      { testCases: 200 },
    );
  });

  it("mounts the history folder in every container, and changes nothing else", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const plain = generateDevcontainer(input);
        const full = generateDevcontainer({ ...input, historyFolder: "/h/r" });
        assert.deepEqual(strings(full.devcontainer["mounts"]), [
          ...strings(plain.devcontainer["mounts"]),
          "source=/h/r,target=/weka/history,type=bind",
        ]);
        assert.deepEqual(
          { ...full.devcontainer, mounts: [] },
          { ...plain.devcontainer, mounts: [] },
        );
        assert.equal(full.composeOverride, plain.composeOverride);
      },
      { testCases: 100 },
    );
  });

  it("mounts the two corrected git files once each, over the files that hold host paths", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const { devcontainer: out, gitFiles } = generateDevcontainer(input);
        const folder = String(out["workspaceFolder"]).replace(/\/$/, "");
        const gitTarget = containerPath(input.gitCommonDir);
        const adminTarget = containerPath(input.gitDir);
        const separator = input.gitDir.includes("/") ? "/" : "\\";
        const [gitfile, gitdir] = [GITFILE_COPY, GITDIR_COPY].map(
          (file) => `${input.gitDir}${separator}${file}`,
        );
        assert.deepEqual(gitFiles, [
          { path: gitfile, content: `gitdir: ${adminTarget}\n` },
          { path: gitdir, content: `${folder}/.git\n` },
        ]);
        // The gitfile points inside the mounted git common directory.
        assert.ok(adminTarget.startsWith(`${gitTarget}/`), adminTarget);
        const mounts = strings(out["mounts"]);
        const expected = [
          `source=${input.gitCommonDir},target=${gitTarget},type=bind`,
          `source=${gitfile},target=${folder}/.git,type=bind`,
          `source=${gitdir},target=${adminTarget}/gitdir,type=bind`,
        ];
        assert.deepEqual(mounts.slice(-3), expected);
        for (const mount of expected) {
          assert.equal(mounts.filter((m) => m === mount).length, 1, mount);
        }
      },
      { testCases: 300 },
    );
  });

  it("adds git's settings after the user's own GIT_CONFIG entries", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const { devcontainer: out } = generateDevcontainer(input);
        const userEnv = record(input.devcontainer?.["containerEnv"] ?? {});
        const env = record(out["containerEnv"]);
        const userCount = Number(userEnv["GIT_CONFIG_COUNT"] ?? 0);
        for (let i = 0; i < userCount; i++) {
          for (const key of [`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`]) {
            assert.equal(env[key], userEnv[key], key);
          }
        }
        const strung = stringRecord(env);
        const settings = gitSettings(strung);
        const folder = String(out["workspaceFolder"]).replace(/\/$/, "");
        assert.equal(settings.length, userCount + 4);
        assert.deepEqual(settings.slice(userCount), [
          ["safe.directory", folder],
          ["gc.worktreePruneExpire", "never"],
          CREDENTIAL_HELPER,
          ["include.path", GIT_SETTINGS],
        ]);
        const numbered = Object.keys(env).filter((key) =>
          key.startsWith("GIT_CONFIG_KEY_"),
        );
        assert.equal(numbered.length, settings.length);
      },
      { testCases: 300 },
    );
  });

  it("starts git's settings at 0 when the user's count isn't a non-negative integer", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const count = tc.draw(
          gs.sampledFrom<unknown>(["", "-1", "1.5", "two", -1, 1.5, null]),
        );
        const { devcontainer: out } = generateDevcontainer({
          ...input,
          devcontainer: {
            ...input.devcontainer,
            containerEnv: { GIT_CONFIG_COUNT: count },
          },
        });
        const env = record(out["containerEnv"]);
        assert.equal(env["GIT_CONFIG_COUNT"], "4");
        assert.equal(env["GIT_CONFIG_KEY_0"], "safe.directory");
      },
      { testCases: 100 },
    );
  });

  it("changes nothing but the weka.config label when given a configHash", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        delete input.configHash;
        const hash = configHash(tc.draw(gs.arrays(gs.text(), { maxSize: 3 })));
        const without = generateDevcontainer(input);
        const given = generateDevcontainer({ ...input, configHash: hash });
        const rendered = JSON.stringify(without);
        assert.equal(rendered.includes(`${LABEL_CONFIG}=`), false);
        assert.equal(rendered.includes(`\\"${LABEL_CONFIG}\\"`), false);
        const label = `${LABEL_CONFIG}=${hash}`;
        const devcontainer = { ...given.devcontainer };
        let composeOverride = given.composeOverride;
        if (composeOverride === undefined) {
          const args = strings(devcontainer["runArgs"]);
          assert.deepEqual(args.slice(-2), ["--label", label]);
          devcontainer["runArgs"] = args.slice(0, -2);
        } else {
          const line = `      "${LABEL_CONFIG}": "${hash}"\n`;
          assert.ok(composeOverride.includes(line), composeOverride);
          composeOverride = composeOverride.replace(line, "");
        }
        assert.deepEqual({ ...given, devcontainer, composeOverride }, without);
      },
      { testCases: 300 },
    );
  });

  it("adds the colour to areas the user hasn't coloured, and changes nothing else", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const colour = worktreeColour(tc.draw(unsafeName()));
        const original = structuredClone(input);
        const without = generateDevcontainer(input);
        const given = generateDevcontainer({ ...input, colour });
        assert.deepEqual(input, original, "the input isn't changed");
        assert.deepEqual(
          { ...given, devcontainer: withoutColours(given.devcontainer) },
          { ...without, devcontainer: withoutColours(without.devcontainer) },
        );

        const before = coloursAt(input.devcontainer);
        const after = coloursAt(given.devcontainer);
        if (before === "blocked") {
          assert.deepEqual(given, without);
          return;
        }
        const user = record(before ?? {});
        const expected = { ...user };
        const themes = Object.values(user).filter(isRecord);
        for (const { background, foregrounds } of VSCODE_AREAS) {
          const keys = [background, ...foregrounds];
          const isTheirs = [user, ...themes].some((colours) =>
            keys.some((key) => key in colours),
          );
          if (isTheirs) continue;
          for (const key of foregrounds) expected[key] = colour.foreground;
          expected[background] = colour.background;
        }
        assert.deepEqual(after, expected);

        const again = generateDevcontainer({
          ...input,
          colour,
          devcontainer: {
            ...record(input.devcontainer),
            customizations: given.devcontainer["customizations"],
          },
        });
        assert.deepEqual(again, given);
      },
      { testCases: 500 },
    );
  });

  it("keeps VS Code off every host port, and leaves the user's own settings to them", () => {
    hegel.test(
      (tc) => {
        const base = drawInput(tc);
        const hosts = Object.values(base.ports).map(({ host }) => String(host));
        const attributes = Object.fromEntries(
          tc
            .draw(
              gs.arrays(gs.sampledFrom([...hosts, "3000", "8000-9000"]), {
                maxSize: 3,
              }),
            )
            .map((key) => [key, { onAutoForward: "notify" }]),
        );
        const settings = {
          ...(tc.draw(gs.booleans()) ? { "editor.tabSize": 2 } : {}),
          ...(tc.draw(gs.booleans()) ? { "remote.forwardOnOpen": true } : {}),
          ...(tc.draw(gs.booleans())
            ? {
                "remote.portsAttributes": tc.draw(
                  gs.sampledFrom<unknown>([attributes, null, "text", [1]]),
                ),
              }
            : {}),
        };
        const input = {
          ...base,
          devcontainer: {
            ...record(base.devcontainer),
            customizations: { vscode: { settings } },
          },
        };
        const out = generateDevcontainer(input).devcontainer;
        const given = coloursAt(out, ["customizations", "vscode", "settings"]);
        if (hosts.length === 0) {
          assert.deepEqual(given, settings);
          return;
        }
        const ignored = Object.fromEntries(
          hosts.map((host) => [host, { onAutoForward: "ignore" }]),
        );
        const theirs = settings["remote.portsAttributes"];
        let merged: unknown = theirs;
        if (theirs === undefined) merged = ignored;
        else if (isRecord(theirs)) merged = { ...ignored, ...theirs };
        assert.deepEqual(given, {
          "remote.forwardOnOpen": false,
          ...settings,
          "remote.portsAttributes": merged,
        });
      },
      { testCases: 300 },
    );
  });

  it("adds only the user namespace for Podman, and the SELinux option to a Compose service", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const userns = tc.draw(
          gs.sampledFrom([undefined, "keep-id", "keep-id:uid=1000,gid=1000"]),
        );
        const without = generateDevcontainer(input);
        const given = generateDevcontainer({ ...input, podman: { userns } });
        const added =
          '    security_opt:\n      - "label=disable"\n' +
          (userns === undefined ? "" : `    userns_mode: "${userns}"\n`);
        const { runArgs, ...rest } = given.devcontainer;
        const { runArgs: before, ...restBefore } = without.devcontainer;
        assert.deepEqual(rest, restBefore);
        assert.deepEqual(given.gitFiles, without.gitFiles);
        if (without.composeOverride !== undefined) {
          assert.equal(given.composeOverride, without.composeOverride + added);
          assert.deepEqual(runArgs, before);
          return;
        }
        assert.equal(given.composeOverride, undefined);
        assert.ok(Array.isArray(runArgs) && Array.isArray(before));
        const args = userns === undefined ? [] : [`--userns=${userns}`];
        // Before weka's own --name, which comes last with the labels.
        const at = before.lastIndexOf("--name");
        assert.deepEqual(runArgs, before.toSpliced(at, 0, ...args));
      },
      { testCases: 200 },
    );
  });

  it("maps Podman's user exactly when that lets a user other than root write to the mounts", () => {
    hegel.test(
      (tc) => {
        const platform = tc.draw(
          gs.sampledFrom(["linux", "win32", "darwin"] as const),
        );
        const compose = tc.draw(gs.booleans());
        const rootless = tc.draw(gs.booleans());
        const own = tc.draw(gs.booleans());
        const key = tc.draw(gs.sampledFrom(["remoteUser", "containerUser"]));
        const user = tc.draw(
          gs.sampledFrom([undefined, "root", "0", "node", "1000"]),
        );
        const id = gs.integers({ minValue: 1, maxValue: 65535 });
        const [uid, gid] = [tc.draw(id), tc.draw(id)];
        const [podman, ids] = tc.draw(
          gs.sampledFrom([
            [undefined, "uid=1000,gid=1000"],
            [{}, "uid=1000,gid=1000"],
            [{ uid }, `uid=${uid},gid=${uid}`],
            [{ gid }, `uid=1000,gid=${gid}`],
            [{ uid, gid }, `uid=${uid},gid=${gid}`],
          ] as const),
        );
        const ownArgs = tc.draw(
          gs.sampledFrom([
            ["--userns=host"],
            ["--userns", "host"],
            ["--uidmap=0:0:1"],
            ["--gidmap", "0:0:1"],
          ]),
        );
        const result = podmanOptions(
          {
            ...(user === undefined ? {} : { [key]: user }),
            runArgs: ["--init", ...(own && !compose ? ownArgs : [])],
          },
          compose ? (own ? { userns_mode: "host" } : {}) : undefined,
          { platform, isRootless: () => rootless },
          podman,
        );
        const maps = rootless && !own && ["node", "1000"].includes(user ?? "");
        // With Compose on Linux, there is always the SELinux option.
        const linux = compose ? {} : undefined;
        const expected = {
          linux: maps && compose ? { userns: "keep-id" } : linux,
          win32: maps ? { userns: `keep-id:${ids}` } : undefined,
          darwin: undefined,
        }[platform];
        assert.deepEqual(result, expected);
      },
      { testCases: 500 },
    );
  });

  it("gives a different configHash when the same text is split differently", () => {
    hegel.test(
      (tc) => {
        const parts = tc.draw(
          gs.arrays(gs.text({ maxSize: 10 }), { minSize: 1, maxSize: 4 }),
        );
        const index = tc.draw(
          gs.integers({ minValue: 0, maxValue: parts.length - 1 }),
        );
        const part = defined(parts[index]);
        const at = tc.draw(gs.integers({ minValue: 0, maxValue: part.length }));
        const split = parts.toSpliced(
          index,
          1,
          part.slice(0, at),
          part.slice(at),
        );
        assert.match(configHash(parts), /^[0-9a-f]{16}$/);
        assert.equal(configHash(parts), configHash([...parts]));
        assert.notEqual(configHash(split), configHash(parts));
      },
      { testCases: 300 },
    );
  });

  it("keeps the section's other fields and every one of its mounts, without duplicates", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const section = record(input.devcontainer);
        const { devcontainer: out } = generateDevcontainer(input);
        for (const key of ["image", "postCreateCommand", "remoteUser"]) {
          if (key in section) assert.deepEqual(out[key], section[key]);
        }
        const mounts = strings(out["mounts"]);
        assert.equal(new Set(mounts).size, mounts.length, "duplicate mount");
        for (const mount of strings(section["mounts"] ?? [])) {
          assert.ok(mounts.includes(mount), `lost ${mount}`);
        }
        const userEnv = Object.fromEntries(
          Object.entries(record(section["containerEnv"] ?? {})).map(
            ([key, value]) => [key, String(value)],
          ),
        );
        const env = stringRecord(out["containerEnv"] ?? {});
        // GIT_CONFIG_COUNT grows; the test below covers git's entries.
        for (const [key, value] of Object.entries(withoutGitConfig(userEnv))) {
          assert.equal(env[key], value);
        }
      },
      { testCases: 300 },
    );
  });

  it("appends --name and the weka labels to runArgs, keeping the user args in order", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const { devcontainer: out, composeOverride } =
          generateDevcontainer(input);
        // Compose configs have no runArgs; the value is passed through.
        if (composeOverride !== undefined) return;
        const name = containerName(input.repo, input.worktree);
        const userArgs = input.devcontainer?.["runArgs"] ?? [];
        assert.deepEqual(out["runArgs"], [
          ...strings(userArgs),
          "--name",
          name,
          "--label",
          `${LABEL_REPO}=${shortHash(input.repo)}`,
          "--label",
          `${LABEL_WORKTREE}=${input.worktree}`,
          ...(input.configHash === undefined
            ? []
            : ["--label", `${LABEL_CONFIG}=${input.configHash}`]),
        ]);
      },
      { testCases: 300 },
    );
  });

  it("throws on a conflict, and weka.json validation rejects the same section", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const conflicting = tc.draw(gs.booleans());
        const section: Record<string, unknown> = {
          ...record(input.devcontainer),
        };
        if (conflicting) {
          const kind = tc.draw(gs.booleans());
          if (kind) {
            section["runArgs"] = drawConflictingRunArgs(tc);
          } else {
            section["containerEnv"] = {
              ...record(section["containerEnv"] ?? {}),
              [tc.draw(
                gs.sampledFrom([
                  "WEKA_PORT_WEB",
                  "WEKA_HOST_PORT_WEB",
                  "WEKA_DEVCONTAINER",
                ]),
              )]: "1",
            };
          }
        }
        // Drop the fields weka.json rejects regardless (set by drawInput).
        for (const key of ["name", "workspaceMount", "appPort"]) {
          delete section[key];
        }
        const label = JSON.stringify(section);
        const parsed = parseConfigValue({
          minimumVersion: "0.1.0",
          devcontainer: section,
        });
        const generated = (() => {
          try {
            generateDevcontainer({ ...input, devcontainer: section });
            return true;
          } catch {
            return false;
          }
        })();
        assert.equal(generated, !conflicting, label);
        assert.equal(parsed.ok, !conflicting, label);
      },
      { testCases: 300 },
    );
  });

  it("quotes the Compose service and gives a valid project name", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const { composeOverride } = generateDevcontainer(input);
        if (composeOverride === undefined) return;
        const service = String(record(input.devcontainer)["service"]);
        assert.ok(
          composeOverride.includes(`\n  ${JSON.stringify(service)}:\n`),
          "service not quoted",
        );
        const match = /^name: "(.*)"$/m.exec(composeOverride);
        const project = defined(match?.[1]);
        assert.match(project, PROJECT_NAME);
        assert.equal(project, composeProjectName(input.repo, input.worktree));
      },
      { testCases: 300 },
    );
  });

  it("is idempotent: the same input gives the same file, and the output feeds back to itself", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const first = generateDevcontainer(input);
        assert.equal(
          renderDevcontainer(first),
          renderDevcontainer(generateDevcontainer(input)),
        );
        // weka's own --name, labels, port variables and git settings are output, not user input, so they're dropped before feeding back.
        const fedRunArgs =
          first.composeOverride === undefined
            ? {
                runArgs: strings(first.devcontainer["runArgs"]).slice(
                  0,
                  input.configHash === undefined ? -6 : -8,
                ),
              }
            : {};
        const env = { ...stringRecord(first.devcontainer["containerEnv"]) };
        // weka's four git settings are the last ones; the user's stay.
        const count = Number(env["GIT_CONFIG_COUNT"]) - 4;
        env["GIT_CONFIG_COUNT"] = String(count);
        const userEnv = record(input.devcontainer?.["containerEnv"] ?? {});
        if (!("GIT_CONFIG_COUNT" in userEnv)) delete env["GIT_CONFIG_COUNT"];
        for (let i = count; i < count + 4; i++) {
          delete env[`GIT_CONFIG_KEY_${i}`];
          delete env[`GIT_CONFIG_VALUE_${i}`];
        }
        const fedEnv = Object.entries(env).filter(
          ([key]) => !OWNED_ENV_PATTERN.test(key),
        );
        const again = generateDevcontainer({
          ...input,
          devcontainer: {
            ...first.devcontainer,
            ...fedRunArgs,
            containerEnv: Object.fromEntries(fedEnv),
          },
        });
        assert.equal(renderDevcontainer(again), renderDevcontainer(first));
      },
      { testCases: 300 },
    );
  });

  it("never gives two worktrees the same container or Compose project name", () => {
    hegel.test(
      (tc) => {
        const names = tc.draw(
          gs.arrays(unsafeName(), { minSize: 1, maxSize: 8 }),
        );
        const slugs = [...pickSlugs(names).values()];
        const repos = tc.draw(
          gs.arrays(gs.sampledFrom(REPOS), {
            minSize: 1,
            maxSize: 3,
            uniqueBy: (r: string) => r,
          }),
        );
        const all = repos.flatMap((repo) =>
          slugs.map((slug) => containerName(repo, slug)),
        );
        assert.equal(new Set(all).size, all.length);
        assert.ok(
          all.every((n) => /^[a-z0-9][A-Za-z0-9._-]*$/.test(n)),
          "not a valid container name",
        );
        const projects = repos.flatMap((repo) =>
          slugs.map((slug) => composeProjectName(repo, slug)),
        );
        assert.equal(new Set(projects).size, projects.length);
        assert.ok(
          projects.every((p) => PROJECT_NAME.test(p)),
          "not a valid Compose project name",
        );
      },
      { testCases: 300 },
    );
  });
});

describe("generateDevcontainer", () => {
  const base: GenerateInput = {
    devcontainer: { dockerComposeFile: "compose.yml", service: "app" },
    repo: "/r",
    worktree: "feat",
    worktreePath: "/wt/feat",
    gitCommonDir: "/r/.git",
    gitDir: "/r/.git/worktrees/feat",
    ports: { web: { container: 3000, host: 20001 } },
  };

  it("keeps the container running when VS Code closes, unless the section says otherwise", () => {
    const compose = { dockerComposeFile: "compose.yml", service: "dev" };
    const actions = [
      {},
      compose,
      { shutdownAction: "stopContainer" },
      { ...compose, shutdownAction: "stopCompose" },
    ].map(
      (devcontainer) =>
        generateDevcontainer({ ...base, devcontainer }).devcontainer[
          "shutdownAction"
        ],
    );
    assert.deepEqual(actions, ["none", "none", "stopContainer", "stopCompose"]);
  });

  it("publishes ports and labels through a Compose override for Compose configs", () => {
    const { devcontainer, composeOverride } = generateDevcontainer(base);
    assert.deepEqual(devcontainer["dockerComposeFile"], [
      "compose.yml",
      "weka.compose.override.yml",
    ]);
    assert.equal("appPort" in devcontainer, false);
    assert.equal("workspaceMount" in devcontainer, false);
    assert.match(
      composeOverride ?? "",
      /\n {4}ports:\n {6}- "127\.0\.0\.1:20001:3000"\n/,
    );
    assert.match(composeOverride ?? "", /"weka.worktree": "feat"/);
    assert.ok(
      composeOverride?.includes(`name: "${composeProjectName("/r", "feat")}"`),
    );
    assert.match(composeOverride ?? "", /\n  "app":\n/);
  });

  it("needs a service for Compose configs", () => {
    assert.throws(
      () =>
        generateDevcontainer({
          ...base,
          devcontainer: { dockerComposeFile: "c.yml" },
        }),
      /needs a 'service'/,
    );
  });

  it("works with no devcontainer section and no ports", () => {
    const { devcontainer, composeOverride } = generateDevcontainer({
      ...base,
      devcontainer: undefined,
      ports: {},
    });
    assert.equal(composeOverride, undefined);
    assert.equal("appPort" in devcontainer, false);
    assert.deepEqual(Object.keys(record(devcontainer["containerEnv"])), [
      "WEKA_DEVCONTAINER",
      "GIT_CONFIG_COUNT",
      ...[0, 1, 2, 3].flatMap((i) => [
        `GIT_CONFIG_KEY_${i}`,
        `GIT_CONFIG_VALUE_${i}`,
      ]),
    ]);
  });

  it("maps Windows paths into the container", () => {
    assert.equal(containerPath("C:\\work\\repo\\.git"), "/c/work/repo/.git");
    assert.equal(containerPath("/home/a/.git"), "/home/a/.git");
    assert.equal(envSuffix("api-server"), "API_SERVER");
  });
});
