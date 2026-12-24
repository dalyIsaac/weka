import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { COMMANDS } from "../src/commands.mts";
import { configSchema, parseConfigValue } from "../src/config.mts";
import { declaredVariables } from "../src/env.mts";
import type { Config } from "../src/config.mts";
import {
  isSignedIn,
  mergeJson,
  stageCopies,
  withTrust,
  withoutSecretServers,
} from "../src/harness-files.mts";
import {
  RESERVED_NAMES,
  claudeIsSignedIn,
  claudeTokenEnv,
  harnessEnv,
  resolveHarnesses,
} from "../src/harnesses.mts";
import { drawHarnesses, variableName } from "./support/generators.mts";
import { withTempDir } from "./support/temp.mts";

const COMMAND_NAMES = COMMANDS.flatMap((c) => [c.name].concat(c.aliases));

function resolved(harnesses: unknown) {
  const config = configSchema.parse({ minimumVersion: "0.1.0", harnesses });
  return resolveHarnesses(config.harnesses);
}

/** What the validator says about a harness called `tool`. */
function errors(harness: unknown): string[] {
  const harnesses = { tool: harness };
  const result = parseConfigValue({ minimumVersion: "0.1.0", harnesses });
  return result.ok ? [] : result.errors;
}

describe("harness names", () => {
  it("can't be any command's name or alias, and the error says which", () => {
    assert.deepEqual(RESERVED_NAMES.toSorted(), COMMAND_NAMES.toSorted());
    hegel.test(
      (tc) => {
        const harnesses = drawHarnesses(tc);
        const name = tc.draw(gs.sampledFrom(COMMAND_NAMES));
        const result = parseConfigValue({
          minimumVersion: "0.1.0",
          harnesses: { ...harnesses, [name]: ["tool"] },
        });
        assert.deepEqual(result.ok ? [] : result.errors, [
          `harnesses.${name}: '${name}' is a weka command, so a harness can't have this name`,
        ]);
      },
      { testCases: 50 },
    );
  });

  it("say what is wrong inside a harness", () => {
    const command = ["x"];
    assert.match(
      errors({ command, persist: ["/etc"] }).join("\n"),
      /^harnesses\.tool\.persist\.0: must be a path in the home folder/,
    );
    assert.match(
      errors({ command, copy: [{ from: "~/../a" }] }).join("\n"),
      /^harnesses\.tool\.copy\.0\.from: must be a path in the home folder/,
    );
    assert.match(errors({ env: [] }).join("\n"), /^harnesses\.tool\.command: /);
  });
});

/** An `env` section that gives Claude Code its token from another host variable. */
function ownToken(lifetime: "session" | "setup"): Config["env"] {
  return { CLAUDE_CODE_OAUTH_TOKEN: { fromHost: "MY_TOKEN", lifetime } };
}

/** The host's token, under both of its names. */
const both = (token: string) => ({
  WEKA_CLAUDE_CODE_OAUTH_TOKEN: token,
  CLAUDE_CODE_OAUTH_TOKEN: token,
});

describe("forwarded variables", () => {
  it("are every harness's, except the config's own, and never hold a value", () => {
    hegel.test(
      (tc) => {
        const harnesses = resolved(drawHarnesses(tc));
        const wanted = [...harnesses.values()].flatMap((h) => h.env);
        const own = tc.draw(
          gs.arrays(
            gs.oneOf(variableName(), gs.sampledFrom([...wanted, "X"])),
            {
              maxSize: 3,
            },
          ),
        );
        const key = tc.draw(
          gs.sampledFrom(["containerEnv", "remoteEnv", "env"]),
        );
        const section = {
          [key]: Object.fromEntries(own.map((name) => [name, "own"])),
        };
        // Also when nothing sets it, so that weka doesn't forward another value.
        const declared = declaredVariables(
          key === "env"
            ? Object.fromEntries(own.map((n) => [n, { fromHost: "UNSET" }]))
            : {},
          {},
        );
        const { CLAUDE_CONFIG_DIR: _, ...env } = harnessEnv(
          harnesses,
          section,
          declared,
          {},
        );
        assert.deepEqual(
          env,
          Object.fromEntries(
            wanted
              .filter((name) => !own.includes(name))
              .map((name) => [name, `\${localEnv:${name}}`]),
          ),
        );
      },
      { testCases: 200 },
    );
  });

  it("take Claude's token from weka's own variable first", () => {
    const harnesses = resolved({});
    const own = { WEKA_CLAUDE_CODE_OAUTH_TOKEN: "weka" };
    const plain = { CLAUDE_CODE_OAUTH_TOKEN: "plain" };
    const cases: [NodeJS.ProcessEnv, string, object][] = [
      [{}, "CLAUDE_CODE_OAUTH_TOKEN", {}],
      [plain, "CLAUDE_CODE_OAUTH_TOKEN", both("plain")],
      [own, "WEKA_CLAUDE_CODE_OAUTH_TOKEN", both("weka")],
      [{ ...plain, ...own }, "WEKA_CLAUDE_CODE_OAUTH_TOKEN", both("weka")],
      [
        { ...plain, WEKA_CLAUDE_CODE_OAUTH_TOKEN: "" },
        "CLAUDE_CODE_OAUTH_TOKEN",
        both("plain"),
      ],
    ];
    for (const [host, name, execEnv] of cases) {
      const env = harnessEnv(harnesses, {}, [], host);
      assert.equal(env["CLAUDE_CODE_OAUTH_TOKEN"], `\${localEnv:${name}}`);
      assert.deepEqual(claudeTokenEnv(harnesses, {}, [], host), execEnv);
    }

    // Not when weka.json sets the token itself, or doesn't forward it.
    const section = { remoteEnv: plain };
    assert.deepEqual(claudeTokenEnv(harnesses, section, [], own), {});
    const declared = declaredVariables(ownToken("session"), {});
    assert.deepEqual(claudeTokenEnv(harnesses, {}, declared, own), {});
    const none = resolved({ claude: { env: [] } });
    assert.deepEqual(claudeTokenEnv(none, {}, [], own), {});
  });

  it("sign Claude Code in when one of its variables isn't empty", () => {
    const harnesses = resolved({});
    const signedIn = (
      section: object,
      env: NodeJS.ProcessEnv,
      own: Config["env"] = {},
    ): boolean =>
      claudeIsSignedIn(
        harnesses,
        { ...section },
        declaredVariables(own, env),
        env,
      );
    assert.equal(signedIn({}, {}), false);
    assert.equal(signedIn({}, { CLAUDE_CODE_OAUTH_TOKEN: "" }), false);
    assert.equal(signedIn({}, { CLAUDE_CODE_OAUTH_TOKEN: "x" }), true);
    assert.equal(signedIn({}, { WEKA_CLAUDE_CODE_OAUTH_TOKEN: "x" }), true);
    // Not forwarded, so the container doesn't get it.
    assert.equal(signedIn({}, { ANTHROPIC_API_KEY: "x" }), false);
    const bedrock = {
      remoteEnv: { CLAUDE_CODE_USE_BEDROCK: "${localEnv:MY_BEDROCK}" },
    };
    assert.equal(signedIn(bedrock, {}), false);
    assert.equal(signedIn(bedrock, { MY_BEDROCK: "1" }), true);

    // The `env` section's own token, from another variable.
    const host = { MY_TOKEN: "x" };
    assert.equal(signedIn({}, host, ownToken("session")), true);
    assert.equal(signedIn({}, host, ownToken("setup")), false);
    const other = { CLAUDE_CODE_OAUTH_TOKEN: "x" };
    assert.equal(signedIn({}, other, ownToken("session")), false);
  });
});

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Every file under `dir`, by its path with slashes. */
function filesIn(dir: string, prefix = ""): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      Object.assign(files, filesIn(path, `${prefix}${entry.name}/`));
    } else files[prefix + entry.name] = readFileSync(path, "utf8");
  }
  return files;
}

const CLAUDE_FILES = [
  "settings.json",
  "CLAUDE.md",
  ".credentials.json",
  "history.jsonl",
  "projects/a/session.jsonl",
  "agents/a.md",
  "agents/.credentials.json",
  "commands/deep/er/b.md",
  "themes/mine.json",
  "skills/s/SKILL.md",
  "skills/s/.CREDENTIALS.json",
];

/** Claude Code's state when it trusts only `folder`. */
const trusted = (folder: string) => ({
  projects: { [folder]: { hasTrustDialogAccepted: true } },
});

describe("copied settings", () => {
  it("are what the host has of the list, never a credential, whatever the container has", () => {
    const { copy } = resolved({}).get("claude")!;
    hegel.test(
      (tc) => {
        const names = tc.draw(
          gs.arrays(gs.sampledFrom(CLAUDE_FILES), { unique: true }),
        );
        withTempDir((dir) => {
          const host = join(dir, "host");
          mkdirSync(host);
          for (const name of names) {
            writeText(
              join(host, name),
              name === "settings.json"
                ? '{"model":"m","env":{"K":"SECRET"},"apiKeyHelper":"SECRET"}'
                : /credentials/i.test(name)
                  ? "SECRET"
                  : name,
            );
          }
          const stage = (to: string, container: string) => {
            mkdirSync(join(dir, to));
            stageCopies(copy, join(dir, to), {
              env: { CLAUDE_CONFIG_DIR: host },
              read: () => container,
              signedIn: false,
              folder: "/workspaces/one",
              warn: (text) => assert.fail(text),
            });
            return filesIn(join(dir, to));
          };
          const staged = stage("one", "");
          assert.doesNotMatch(JSON.stringify(staged), /SECRET/);

          const found = Object.entries(staged).flatMap(([path, text]) => {
            const [index = "", ...rest] = path.split("/");
            const target = copy[Number(index)]!.to.slice("~/.claude/".length);
            if (target === ".claude.json") return [];
            const name = [target, ...rest].join("/");
            if (name === "settings.json") {
              assert.deepEqual(JSON.parse(text), { model: "m" });
            } else assert.equal(text, name);
            return [name];
          });
          const expected = names.filter((name) =>
            /^(settings\.json|CLAUDE\.md|(agents|commands|skills|themes)\/(?!.*credentials).*)$/i.test(
              name,
            ),
          );
          assert.deepEqual(found.toSorted(), expected.toSorted());

          // What the container planted doesn't come back.
          const planted = JSON.stringify({
            mcpServers: { planted: { command: "x" } },
            kept: 1,
            ...trusted("/workspaces/two"),
          });
          const again = stage("two", planted);
          const state = String(copy.length - 1);
          assert.deepEqual(JSON.parse(again[state] ?? ""), {
            kept: 1,
            projects: {
              ...trusted("/workspaces/two").projects,
              ...trusted("/workspaces/one").projects,
            },
          });
          assert.deepEqual(
            { ...again, [state]: "" },
            { ...staged, [state]: "" },
          );
        });
      },
      { testCases: 60 },
    );
  });

  it("aren't copied when a JSON file can't be read, because it can't be filtered", () => {
    withTempDir((dir) => {
      const host = join(dir, "host");
      const to = join(dir, "to");
      mkdirSync(to);
      writeText(join(host, "settings.json"), '{"env":{"K":"SECRET"');
      const warnings: string[] = [];
      stageCopies(resolved({}).get("claude")!.copy, to, {
        env: { CLAUDE_CONFIG_DIR: host },
        read: () => "",
        signedIn: true,
        folder: "/workspaces/one",
        warn: (text) => warnings.push(text),
      });
      assert.equal(existsSync(join(to, "0")), false);
      assert.match(warnings.join("\n"), /settings\.json isn't a valid JSON/);
    });
  });
});

describe("trust", () => {
  it("is given to the worktree's folder, and keeps the rest of the state", () => {
    const folder = "/workspaces/one";
    const state = {
      theme: "x",
      projects: { "/other": { a: 1 }, [folder]: { b: 2 } },
    };
    const expected = {
      theme: "x",
      projects: {
        "/other": { a: 1 },
        [folder]: { b: 2, hasTrustDialogAccepted: true },
      },
    };
    assert.deepEqual(withTrust(state, folder), expected);
    assert.deepEqual(withTrust(expected, folder), expected);
    for (const projects of [undefined, null, "x"]) {
      assert.deepEqual(withTrust({ projects }, folder)["projects"], {
        ...Object(projects),
        [folder]: { hasTrustDialogAccepted: true },
      });
    }
  });
});

describe("Bedrock settings", () => {
  const SAFE = [
    "CLAUDE_CODE_USE_BEDROCK",
    "AWS_REGION",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
  ];
  const OTHERS = [
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "MY_AWS_REGION",
    "AWS_REGION_KEY",
  ];

  it("are the only variables copied from the settings, and sign Claude Code in when they turn it on", () => {
    const harnesses = resolved({});
    const entry = harnesses.get("claude")!.copy[0]!;
    hegel.test(
      (tc) => {
        const names = tc.draw(
          gs.arrays(
            gs.oneOf(gs.sampledFrom([...SAFE, ...OTHERS]), variableName()),
            { unique: true },
          ),
        );
        const on = tc.draw(gs.sampledFrom(["1", "true", "0", "false", ""]));
        const env = Object.fromEntries(
          names.map((name) => [name, name === SAFE[0] ? on : "value"]),
        );
        const kept = Object.entries(env).filter(([n]) => SAFE.includes(n));
        const host = { model: "m", env };
        assert.deepEqual(mergeJson(entry, host, {}), {
          model: "m",
          ...(kept.length > 0 ? { env: Object.fromEntries(kept) } : {}),
        });

        withTempDir((dir) => {
          writeText(join(dir, "settings.json"), JSON.stringify(host));
          assert.equal(
            isSignedIn(harnesses, {}, [], { CLAUDE_CONFIG_DIR: dir }),
            names.includes(SAFE[0]!) && ["1", "true"].includes(on),
          );
        });
      },
      { testCases: 200 },
    );
  });

  it("don't sign Claude Code in when weka doesn't copy them", () => {
    withTempDir((dir) => {
      const env = { CLAUDE_CONFIG_DIR: dir };
      assert.equal(isSignedIn(resolved({}), {}, [], env), false);
      writeText(
        join(dir, "settings.json"),
        '{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}',
      );
      const none = resolved({ claude: { copy: [] } });
      assert.equal(isSignedIn(none, {}, [], env), false);
    });
  });
});

describe("merged JSON files", () => {
  const json = gs.composite((tc) =>
    Object.fromEntries(
      tc
        .draw(gs.arrays(gs.sampledFrom(["a", "b", "c", "d"]), { unique: true }))
        .map((key): [string, unknown] => [key, tc.draw(gs.integers())]),
    ),
  );
  const keys = gs.arrays(gs.sampledFrom(["a", "b", "c", "d"]));

  it("take the chosen keys from the host, and only with `only` the rest from the container", () => {
    hegel.test(
      (tc) => {
        const host = tc.draw(json);
        const container = tc.draw(json);
        const only = tc.draw(gs.booleans()) ? tc.draw(keys) : undefined;
        const omit = tc.draw(gs.booleans()) ? tc.draw(keys) : undefined;
        const entry = { from: "~/a", to: "~/a", only, omit };
        const merged = mergeJson(entry, host, container);
        for (const key of ["a", "b", "c", "d"]) {
          const chosen = only?.includes(key) ?? true;
          const expected = !chosen
            ? container[key]
            : omit?.includes(key)
              ? undefined
              : host[key];
          assert.equal(merged[key], expected, key);
        }
        assert.deepEqual(mergeJson(entry, host, merged), merged);
      },
      { testCases: 200 },
    );
  });

  it("leave out exactly the MCP servers with a literal value in env or headers", () => {
    hegel.test(
      (tc) => {
        const values = tc.draw(
          gs.arrays(
            gs.sampledFrom<unknown>([
              "${TOKEN}",
              "Bearer ${TOKEN}",
              "SECRET",
              "$SECRET",
              "${TOKEN:-SECRET}",
              "",
              5,
            ]),
            { maxSize: 3 },
          ),
        );
        const key = tc.draw(gs.sampledFrom(["env", "headers"]));
        const server = {
          command: "x",
          [key]: Object.fromEntries(values.map((v, i) => [`K${i}`, v])),
        };
        const plain = { command: "y" };
        const { state, skipped } = withoutSecretServers({
          other: 1,
          mcpServers: { server, plain },
        });
        const safe = values.every((v) => String(v).endsWith("${TOKEN}"));
        assert.deepEqual(skipped, safe ? [] : ["server"]);
        assert.deepEqual(state, {
          other: 1,
          mcpServers: safe ? { server, plain } : { plain },
        });
      },
      { testCases: 200 },
    );
  });
});
