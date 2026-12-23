import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { decideUp, type UpAction } from "../src/container-commands.mts";
import { generateDevcontainer } from "../src/devcontainer-config.mts";
import { baseImages } from "../src/dockerfile.mts";
import { run } from "../src/index.mts";
import { substituteVariables } from "../src/variables.mts";
import { slugClashes } from "../src/worktrees.mts";
import { skipUnlessCi } from "./support/skip.mts";
import { tempDirInsideRepoReason, withTempDirAsync } from "./support/temp.mts";

/** Few values, so that equal halves are common. */
const half = gs.sampledFrom(["0123456789abcdef", "fedcba9876543210"]);

function drawFingerprint(tc: hegel.TestCase): string {
  return `${tc.draw(half)}.${tc.draw(half)}`;
}

/** A container's label: a fingerprint, something else, or none. */
function drawLabel(tc: hegel.TestCase): string | undefined {
  if (tc.draw(gs.booleans())) return drawFingerprint(tc);
  return tc.draw(gs.booleans()) ? tc.draw(gs.text({ maxSize: 40 })) : undefined;
}

/** Why a container with the label `old` is recreated for `label`, a different one. */
function expectedReason(old: string | undefined, label: string): string {
  const [config, image] = label.split(".");
  if (old === undefined || !/^[0-9a-f]{16}\.[0-9a-f]{16}$/.test(old)) {
    return "the configuration changed";
  }
  const [oldConfig, oldImage] = old.split(".");
  if (oldImage === image) return "the configuration changed";
  return oldConfig === config
    ? "the image changed"
    : "the configuration and the image changed";
}

function expectedAction(
  container: NonNullable<Parameters<typeof decideUp>[0]>,
  label: string,
  rebuild: boolean,
): UpAction {
  if (rebuild) return { action: "recreate", reason: "--rebuild was given" };
  if (container.label !== label) {
    return {
      action: "recreate",
      reason: expectedReason(container.label, label),
    };
  }
  if (container.unfinished) {
    return { action: "recreate", reason: "its setup didn't finish" };
  }
  return { action: container.running ? "none" : "start" };
}

describe("decideUp", () => {
  it("creates, recreates with the right reason, starts or does nothing", () => {
    hegel.test(
      (tc) => {
        const label = drawFingerprint(tc);
        const rebuild = tc.draw(gs.booleans());
        if (tc.draw(gs.booleans())) {
          assert.deepEqual(decideUp(undefined, label, rebuild), {
            action: "create",
          });
          return;
        }
        const container = {
          label: drawLabel(tc),
          running: tc.draw(gs.booleans()),
          unfinished: tc.draw(gs.booleans()),
        };
        assert.deepEqual(
          decideUp(container, label, rebuild),
          expectedAction(container, label, rebuild),
        );
      },
      { testCases: 300 },
    );
  });
});

describe("up and down over arbitrary arguments", () => {
  it("never throw, and succeed only for help", async (t) => {
    // Inside a repository they could reach a real container engine.
    if (skipUnlessCi(t, tempDirInsideRepoReason())) return;
    const word = gs.oneOf(
      gs.sampledFrom(["--rebuild", "--yes", "--help", "-h", "--", "main", ""]),
      gs.text({ maxSize: 8 }),
    );
    await withTempDirAsync(async (dir) => {
      await hegel.testAsync(
        async (tc) => {
          const command = tc.draw(gs.sampledFrom(["up", "down"]));
          const args = tc.draw(gs.arrays(word, { maxSize: 4 }));
          const result = await run([command, ...args], {
            cwd: dir,
            version: "0.1.2",
          });
          const end = args.indexOf("--");
          const help = args
            .slice(0, end === -1 ? args.length : end)
            .some((arg) => arg === "-h" || arg === "--help");
          assert.equal(result.exitCode, help ? 0 : 1, JSON.stringify(args));
          if (!help) assert.match(result.stderr, /^weka/);
        },
        { testCases: 100 },
      );
    });
  });
});

const name = gs.sampledFrom(["base", "Node", "ubuntu", "my-img"]);

/** A keyword in any case. */
function drawCase(tc: hegel.TestCase, word: string): string {
  return tc.draw(gs.booleans()) ? word : word.toLowerCase();
}

/** An instruction, sometimes continued over lines with comments between. */
function drawLines(tc: hegel.TestCase, parts: readonly string[]): string {
  let text = parts[0] ?? "";
  for (const part of parts.slice(1)) {
    const joint = tc.draw(
      gs.sampledFrom([" ", " \\\n  ", " \\\n# FROM comment\n\n  "]),
    );
    text += `${joint}${part}`;
  }
  return text;
}

/** An image's name, or nothing. */
function drawName(tc: hegel.TestCase): string | undefined {
  return tc.draw(gs.booleans()) ? tc.draw(name) : undefined;
}

/** ARG lines before the first FROM, with the build args and the values that they give. */
function drawArgs(tc: hegel.TestCase): {
  lines: string[];
  values: Map<string, string>;
  buildArgs: Record<string, string>;
} {
  const lines: string[] = [];
  const values = new Map<string, string>();
  const buildArgs: Record<string, string> = {};
  for (const arg of ["A", "B"]) {
    if (!tc.draw(gs.booleans())) continue;
    const fallback = drawName(tc);
    const given = drawName(tc);
    const quoted = tc.draw(gs.booleans()) ? `"${fallback}"` : fallback;
    const text = fallback === undefined ? arg : `${arg}=${quoted}`;
    lines.push(drawLines(tc, [drawCase(tc, "ARG"), text]));
    if (given !== undefined) buildArgs[arg] = given;
    const value = given ?? fallback;
    if (value !== undefined) values.set(arg, value);
  }
  return { lines, values, buildArgs };
}

/**
 * What a FROM line names, and the image that it pulls: undefined when a variable
 * has no value, and empty when it pulls nothing.
 */
function drawReference(
  tc: hegel.TestCase,
  values: ReadonlyMap<string, string>,
  stages: readonly string[],
  tag: number,
): { reference: string; image: string | undefined } {
  const arg = tc.draw(gs.sampledFrom(["A", "B", "C"]));
  const value = values.get(arg);
  const literal = `${tc.draw(name)}:${tag}`;
  const kind = tc.draw(
    gs.sampledFrom(["literal", "braced", "plain", "default", "other"] as const),
  );
  switch (kind) {
    case "literal":
      return { reference: literal, image: literal };
    case "braced":
      return { reference: `\${${arg}}:1`, image: value && `${value}:1` };
    case "plain":
      return { reference: `$${arg}`, image: value };
    case "default":
      return { reference: `\${${arg}:-${literal}}`, image: value ?? literal };
    case "other":
      break;
  }
  const named = stages.length > 0 && tc.draw(gs.booleans());
  const reference = named ? tc.draw(gs.sampledFrom([...stages])) : "scratch";
  return { reference, image: "" };
}

describe("baseImages", () => {
  it("finds what the FROM lines pull, with ARG values and build args", () => {
    hegel.test(
      (tc) => {
        const { lines, values, buildArgs } = drawArgs(tc);
        const images = new Set<string>();
        const unresolved = new Set<string>();
        const stages: string[] = [];
        const count = tc.draw(gs.integers({ minValue: 1, maxValue: 4 }));
        for (let i = 0; i < count; i++) {
          const drawn = drawReference(tc, values, stages, i % 2);
          const { reference, image } = drawn;
          if (image === undefined) unresolved.add(reference);
          else if (image !== "") images.add(image);
          const parts = [drawCase(tc, "FROM")];
          if (tc.draw(gs.booleans())) parts.push("--platform=$BUILDPLATFORM");
          parts.push(reference);
          if (tc.draw(gs.booleans())) {
            stages.push(`stage${i}`);
            parts.push(drawCase(tc, "AS"), `stage${i}`);
          }
          lines.push(drawLines(tc, parts));
          lines.push(
            tc.draw(
              gs.sampledFrom([
                "# FROM commented",
                "",
                "RUN echo FROM here",
                "RUN cat <<EOF\nFROM inside\nEOF",
                "ARG A=after-from",
              ]),
            ),
          );
        }
        const dockerfile = lines.join(tc.draw(gs.sampledFrom(["\n", "\r\n"])));
        const found = baseImages(dockerfile, buildArgs);
        assert.deepEqual(
          found.images.map((base) => base.image).toSorted(),
          [...images].toSorted(),
          dockerfile,
        );
        assert.deepEqual(
          found.unresolved.toSorted(),
          [...unresolved].toSorted(),
          dockerfile,
        );
      },
      { testCases: 300 },
    );
  });

  it("keeps a resolvable --platform", () => {
    assert.deepEqual(
      baseImages("ARG P=linux/arm64\nFROM --platform=$P a\n").images,
      [{ image: "a", platform: "linux/arm64" }],
    );
  });

  it("never throws", () => {
    hegel.test(
      (tc) => {
        const word = gs.oneOf(
          gs.sampledFrom(["FROM", "ARG", "as", "$", "{", "}", "\\", "<<", "="]),
          gs.sampledFrom([" ", "\n", '"', "'", "#"]),
          gs.text({ maxSize: 5 }),
        );
        baseImages(tc.draw(gs.arrays(word, { maxSize: 30 })).join(""));
      },
      { testCases: 300 },
    );
  });
});

describe("substituteVariables", () => {
  it("replaces the host's variables and leaves everything else", () => {
    const folder = "/work/repo.worktrees/feat";
    const variables = {
      localWorkspaceFolder: folder,
      env: { SET: "value", EMPTY: "" },
    };
    const segments: [string, string][] = [
      ["${localWorkspaceFolder}", folder],
      ["${localWorkspaceFolderBasename}", "feat"],
      ["${localEnv:SET}", "value"],
      ["${localEnv:SET:other}", "value"],
      ["${localEnv:UNSET}", ""],
      ["${localEnv:EMPTY:a:b}", "a:b"],
      ["${localEnv:UNSET:}", ""],
      ["${containerEnv:SET}", "${containerEnv:SET}"],
      ["${HOME}", "${HOME}"],
      ["$SET", "$SET"],
    ];
    hegel.test(
      (tc) => {
        const segment = gs.oneOf(
          gs.sampledFrom(segments),
          gs.sampledFrom(["", " ", "a", "}", ":"].map((t) => [t, t])),
        );
        const parts = tc.draw(gs.arrays(segment, { maxSize: 6 }));
        assert.equal(
          substituteVariables(parts.map((p) => p[0]).join(""), variables),
          parts.map((p) => p[1]).join(""),
        );
      },
      { testCases: 300 },
    );
  });
});

describe("slugClashes", () => {
  it("finds the other folders with the same name, ignoring case and unsafe characters", () => {
    hegel.test(
      (tc) => {
        const entry = gs.tuples(
          gs.sampledFrom(["a", "b", "c"]),
          gs.sampledFrom(["my-review", "My review", "my  review", "other"]),
        );
        const entries = [
          ...new Map(
            tc
              .draw(gs.arrays(entry, { minSize: 1, maxSize: 6 }))
              .map(([dir, slug]) => [
                `/${dir}/${slug}`,
                { path: `/${dir}/${slug}`, slug },
              ]),
          ).values(),
        ];
        const one = tc.draw(gs.sampledFrom(entries));
        assert.deepEqual(
          slugClashes(one, entries),
          entries.filter(
            (e) =>
              e !== one && /review/i.test(e.slug) === /review/i.test(one.slug),
          ),
        );
      },
      { testCases: 200 },
    );
  });
});

describe("the Compose override", () => {
  it("escapes every $ in the workspace volume", () => {
    hegel.test(
      (tc) => {
        const text = gs
          .arrays(gs.sampledFrom(["$", "$$", "{", "a", " ", "/", "}"]), {
            maxSize: 8,
          })
          .map((parts) => parts.join(""));
        const worktreePath = `/w/${tc.draw(text)}`;
        const { composeOverride } = generateDevcontainer({
          devcontainer: {
            dockerComposeFile: "c.yml",
            service: "app",
            workspaceFolder: "/code",
          },
          repo: "/r",
          worktree: "feat",
          worktreePath,
          gitCommonDir: "/r/.git",
          gitDir: "/r/.git/worktrees/feat",
          ports: {},
        });
        const volume = String(
          JSON.parse(/^ {6}- (".*:cached")$/m.exec(composeOverride ?? "")![1]!),
        );
        assert.doesNotMatch(volume.replaceAll("$$", ""), /\$/);
        assert.equal(
          volume.replaceAll("$$", "$"),
          `${worktreePath}:/code:cached`,
        );
      },
      { testCases: 200 },
    );
  });
});
