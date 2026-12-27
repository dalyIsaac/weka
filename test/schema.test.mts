import assert from "node:assert/strict";
import { readFileSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  UNSUPPORTED_DEVCONTAINER_PROPERTIES,
  parseConfigValue,
} from "../src/config.mts";
import {
  buildSchema,
  installSchema,
  readPackagedSchema,
  schemaUrl,
} from "../src/schema.mts";
import { getVersion } from "../src/index.mts";
import {
  MUTATIONS,
  REJECTED_DEVCONTAINER_KEYS,
  drawConflictingRunArgs,
  drawDevcontainer,
  drawInvalidPortName,
  editedWekaConfig,
  mutateConfig,
  portName,
  drawRunArgs,
  portNumber,
  semverVersion,
  wekaConfig,
} from "./support/generators.mts";
import { withTempDir } from "./support/temp.mts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const packagedSchema: Record<string, unknown> =
  JSON.parse(readPackagedSchema());
const vendoredDevcontainer: Record<string, unknown> = JSON.parse(
  readFileSync(join(ROOT, "schemas", "devcontainer.schema.json"), "utf8"),
);

const ajv = new Ajv2020({ strict: false });
addFormats.default(ajv);
const validateSchema = ajv.compile(packagedSchema);

/** True when the JSON Schema accepts the value. */
function schemaAccepts(value: unknown): boolean {
  return validateSchema(value);
}

/** True when the only validator errors are duplicate port numbers, which JSON Schema can't express. */
function onlyDuplicatePorts(errors: string[]): boolean {
  return errors.length > 0 && errors.every((e) => /already named/.test(e));
}

describe("schema and validator equivalence", () => {
  it("agrees with parseConfigValue on edited valid configs", () => {
    let accepted = 0;
    let rejected = 0;
    const cases = 400;
    hegel.test(
      (tc) => {
        const value = tc.draw(editedWekaConfig());
        // zod only enforces the list of unsupported devcontainer keys, which
        // the mutation test below covers. The embedded schema is stricter, so
        // the devcontainer section is out of scope here (see its own tests).
        delete value["devcontainer"];
        const result = parseConfigValue(value);
        const schemaOk = schemaAccepts(value);
        if (result.ok) accepted++;
        else rejected++;
        if (!result.ok && onlyDuplicatePorts(result.errors)) {
          // The schema can't express unique port numbers; see the duplicate-port test below.
          assert.equal(schemaOk, true, JSON.stringify(value));
          return;
        }
        assert.equal(schemaOk, result.ok, JSON.stringify(value));
      },
      { testCases: cases },
    );
    // Guard against the generator degrading into only valid or only invalid values.
    assert.ok(accepted >= cases * 0.15, `only ${accepted} accepted cases`);
    assert.ok(rejected >= cases * 0.15, `only ${rejected} rejected cases`);
  });

  it("accepts generated valid configs in both", () => {
    hegel.test(
      (tc) => {
        const config = tc.draw(wekaConfig());
        assert.equal(parseConfigValue(config).ok, true, JSON.stringify(config));
        assert.equal(schemaAccepts(config), true, JSON.stringify(config));
      },
      { testCases: 200 },
    );
  });

  it("rejects mutated configs in both", () => {
    hegel.test(
      (tc) => {
        const config = tc.draw(wekaConfig());
        const mutation = tc.draw(gs.sampledFrom([...MUTATIONS]));
        const key = tc.draw(gs.sampledFrom([...REJECTED_DEVCONTAINER_KEYS]));
        const mutated = mutateConfig(config, mutation, key);
        assert.equal(
          parseConfigValue(mutated).ok,
          false,
          `${mutation} ${JSON.stringify(mutated)}`,
        );
        assert.equal(
          schemaAccepts(mutated),
          false,
          `${mutation} ${JSON.stringify(mutated)}`,
        );
      },
      { testCases: 200 },
    );
  });

  it("rejects duplicate port numbers in the validator only", () => {
    hegel.test(
      (tc) => {
        const [first, second] = tc.draw(
          gs.arrays(portName(), { minSize: 2, maxSize: 2, unique: true }),
        );
        const port = tc.draw(portNumber());
        const config = {
          minimumVersion: tc.draw(semverVersion()),
          ports: { [first ?? "a"]: port, [second ?? "b"]: port },
        };
        const result = parseConfigValue(config);
        assert.equal(result.ok, false, JSON.stringify(config));
        assert.match(
          result.ok ? "" : result.errors.join("\n"),
          /already named/,
        );
        assert.equal(schemaAccepts(config), true, JSON.stringify(config));
      },
      { testCases: 100 },
    );
  });

  it("rejects a port name that is not kebab-case in both", () => {
    hegel.test(
      (tc) => {
        const valid = tc.draw(portName());
        const invalid = drawInvalidPortName(tc, valid);
        const config = {
          minimumVersion: "0.1.0",
          ports: { [invalid]: tc.draw(portNumber()) },
        };
        assert.equal(
          parseConfigValue(config).ok,
          false,
          JSON.stringify(config),
        );
        assert.equal(schemaAccepts(config), false, JSON.stringify(config));
      },
      { testCases: 100 },
    );
  });
});

const devcontainerPlain = (value: unknown): boolean =>
  schemaAccepts({ minimumVersion: "0.1.0", devcontainer: value });

const customizationsAccepted = (customizations: unknown): boolean =>
  devcontainerPlain({ image: "x", customizations });

describe("devcontainer section in the embedded schema", () => {
  it("accepts generated devcontainers", () => {
    hegel.test(
      (tc) => {
        const devcontainer = tc.draw(gs.composite(drawDevcontainer));
        assert.equal(
          devcontainerPlain(devcontainer),
          true,
          JSON.stringify(devcontainer),
        );
      },
      { testCases: 100 },
    );
  });

  it("rejects a generated devcontainer after one invalidating edit", () => {
    const edits: Array<(dc: Record<string, unknown>) => void> = [
      (dc) => {
        dc["image"] = 5;
      },
      (dc) => {
        dc["foo"] = "bar";
      },
      (dc) => {
        dc["postCreateCommand"] = 5;
      },
      (dc) => {
        dc["remoteUser"] = ["a"];
      },
      (dc) => {
        dc["containerEnv"] = { A: 1 };
      },
      (dc) => {
        dc["build"] = { dockerfile: "Dockerfile" };
        dc["dockerFile"] = "Dockerfile";
      },
      (dc) => {
        dc["dockerComposeFile"] = "compose.yml";
      },
    ];
    hegel.test(
      (tc) => {
        const devcontainer = tc.draw(gs.composite(drawDevcontainer));
        const index = tc.draw(
          gs.integers({ minValue: 0, maxValue: edits.length - 1 }),
        );
        edits[index]?.(devcontainer);
        assert.equal(
          devcontainerPlain(devcontainer),
          false,
          `${index} ${JSON.stringify(devcontainer)}`,
        );
      },
      { testCases: 100 },
    );
  });

  it("accepts and rejects the runArgs and containerEnv weka owns exactly as the validator does", () => {
    hegel.test(
      (tc) => {
        const devcontainer = tc.draw(gs.composite(drawDevcontainer));
        const conflicting = tc.draw(gs.booleans());
        if (conflicting && tc.draw(gs.booleans())) {
          devcontainer["runArgs"] = tc.draw(
            gs.composite(drawConflictingRunArgs),
          );
        } else if (conflicting) {
          devcontainer["containerEnv"] = {
            WEKA_PORT_WEB: "1",
            ...(tc.draw(gs.booleans()) ? { WEKA_HOST_PORT_WEB: "2" } : {}),
          };
        } else if (tc.draw(gs.booleans())) {
          devcontainer["runArgs"] = tc.draw(gs.composite(drawRunArgs));
        }
        const value = { minimumVersion: "0.1.0", devcontainer };
        const json = JSON.stringify(value);
        assert.equal(parseConfigValue(value).ok, !conflicting, json);
        assert.equal(schemaAccepts(value), !conflicting, json);
      },
      { testCases: 200 },
    );
  });

  it("agrees with the validator on weka.config labels and names like them", () => {
    hegel.test(
      (tc) => {
        const flag = tc.draw(
          gs.sampledFrom(["", "-l", "-l=", "--label", "--label="]),
        );
        const key = tc.draw(
          gs.sampledFrom([
            "weka.config",
            "weka.configs",
            "weka.confi",
            "weka-config",
            "my.weka.config",
          ]),
        );
        const suffix = tc.draw(gs.sampledFrom(["", "=", "=abc"]));
        const config = {
          minimumVersion: "0.1.0",
          devcontainer: { image: "x", runArgs: [`${flag}${key}${suffix}`] },
        };
        const accepted = key !== "weka.config";
        const json = JSON.stringify(config);
        assert.equal(parseConfigValue(config).ok, accepted, json);
        assert.equal(schemaAccepts(config), accepted, json);
      },
      { testCases: 200 },
    );
  });

  it("rejects each runArgs token and containerEnv key weka owns", () => {
    for (const runArgs of [
      ["--name=x"],
      ["-P"],
      ["--publish-all"],
      ["-p3000:3000"],
      ["--label", "weka.repo=x"],
      ["-lweka.worktree=x"],
    ]) {
      assert.equal(
        devcontainerPlain({ image: "x", runArgs }),
        false,
        JSON.stringify(runArgs),
      );
    }
    assert.equal(
      devcontainerPlain({
        image: "x",
        containerEnv: { WEKA_HOST_PORT_WEB: "1" },
      }),
      false,
    );
    assert.equal(
      devcontainerPlain({
        image: "x",
        runArgs: ["--label", "team=core", "-lweka.other=1"],
      }),
      true,
    );
  });

  it("matches the examples called out in the issue", () => {
    assert.equal(devcontainerPlain({ image: 5 }), false);
    assert.equal(devcontainerPlain({ image: "x", foo: 1 }), false);
    assert.equal(
      devcontainerPlain({ image: "x", postCreateCommand: 5 }),
      false,
    );
    assert.equal(
      devcontainerPlain({
        image: "node:22",
        postCreateCommand: "npm ci",
        remoteUser: "node",
        containerEnv: { A: "1" },
      }),
      true,
    );
  });

  it("checks customizations.vscode", () => {
    assert.equal(
      customizationsAccepted({
        vscode: {
          extensions: [
            "dbaeumer.vscode-eslint",
            "-ms-dotnettools.csharp",
            "ms-python.python@2024.1.0",
            "rust-lang.rust-analyzer@prerelease",
          ],
          settings: { "editor.formatOnSave": true },
          devPort: 1234,
          mcp: { servers: {} },
          other: true,
        },
        jetbrains: { backend: "IntelliJ" },
      }),
      true,
    );
    for (const vscode of [
      [],
      { extensions: "dbaeumer.vscode-eslint" },
      { extensions: ["vscode-eslint"] },
      { settings: [] },
      { devPort: "1234" },
      { mcp: true },
    ]) {
      assert.equal(
        customizationsAccepted({ vscode }),
        false,
        JSON.stringify(vscode),
      );
    }
  });

  it("has none of the unsupported properties anywhere", () => {
    const defs = packagedSchema["$defs"];
    const found: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (Array.isArray(node)) {
        node.forEach((item, i) => walk(item, `${path}/${i}`));
        return;
      }
      if (typeof node !== "object" || node === null) return;
      for (const [key, value] of Object.entries(node)) {
        if (key === "properties" && typeof value === "object" && value) {
          for (const name of Object.keys(UNSUPPORTED_DEVCONTAINER_PROPERTIES)) {
            if (Object.hasOwn(value, name)) found.push(`${path}/${name}`);
          }
        }
        walk(value, `${path}/${key}`);
      }
    };
    walk(defs, "#/$defs");
    assert.deepEqual(found, []);
    assert.deepEqual(
      [...REJECTED_DEVCONTAINER_KEYS].toSorted(),
      Object.keys(UNSUPPORTED_DEVCONTAINER_PROPERTIES).toSorted(),
    );
  });

  it("has only $defs-rooted or properties-rooted references", () => {
    const refs: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (typeof node === "object" && node !== null) {
        for (const [key, value] of Object.entries(node)) {
          if (key === "$ref" && typeof value === "string") refs.push(value);
          else walk(value);
        }
      }
    };
    walk(packagedSchema);
    assert.ok(refs.length > 0);
    for (const ref of refs) {
      assert.ok(
        ref.startsWith("#/$defs/") || ref.startsWith("#/properties/"),
        ref,
      );
      assert.ok(!ref.includes("#/definitions/"), ref);
    }
  });
});

describe("buildSchema on a changed devcontainer schema", () => {
  const version = "0.0.0";

  it("throws on an external $ref", () => {
    const changed = structuredClone(vendoredDevcontainer);
    const definitions: unknown = changed["definitions"];
    assert.ok(typeof definitions === "object" && definitions !== null);
    Reflect.set(definitions, "external", {
      $ref: "https://example.com/other.json",
    });
    assert.throws(() => buildSchema(version, changed), /unsupported \$ref/);
  });

  it("throws when customizations is missing from it", () => {
    const changed = structuredClone(vendoredDevcontainer);
    const definitions: unknown = changed["definitions"];
    assert.ok(typeof definitions === "object" && definitions !== null);
    for (const definition of Object.values(definitions)) {
      const properties: unknown = Reflect.get(definition, "properties");
      if (typeof properties === "object" && properties !== null) {
        Reflect.deleteProperty(properties, "customizations");
      }
    }
    assert.throws(
      () => buildSchema(version, changed),
      /'customizations' isn't in the devcontainer schema/,
    );
  });

  it("throws when an unsupported key is missing from it", () => {
    hegel.test(
      (tc) => {
        const key = tc.draw(gs.sampledFrom([...REJECTED_DEVCONTAINER_KEYS]));
        const changed = structuredClone(vendoredDevcontainer);
        const definitions: unknown = changed["definitions"];
        assert.ok(typeof definitions === "object" && definitions !== null);
        for (const definition of Object.values(definitions)) {
          const properties: unknown = Reflect.get(definition, "properties");
          if (typeof properties === "object" && properties !== null) {
            Reflect.deleteProperty(properties, key);
          }
        }
        assert.throws(
          () => buildSchema(version, changed),
          new RegExp(`'${key}' isn't in the devcontainer schema`),
        );
      },
      { testCases: 16 },
    );
  });
});

/** The state of the schema copy before installSchema runs. */
type PriorState =
  | { kind: "missing" }
  | { kind: "text"; content: string }
  | { kind: "bytes"; content: Uint8Array };

function drawPriorState(tc: hegel.TestCase): PriorState {
  const current = readPackagedSchema();
  const kind = tc.draw(gs.integers({ minValue: 0, maxValue: 5 }));
  switch (kind) {
    case 0:
      return { kind: "missing" };
    case 1:
      return { kind: "text", content: "" };
    case 2:
      return { kind: "text", content: tc.draw(gs.text({ maxSize: 40 })) };
    case 3:
      return { kind: "bytes", content: tc.draw(gs.binary({ maxSize: 40 })) };
    case 4:
      return { kind: "text", content: current };
    default:
      return { kind: "text", content: `${current}\n` };
  }
}

describe("schema copy", () => {
  it("installSchema leaves the packaged schema, and then changes nothing", () => {
    hegel.test(
      (tc) => {
        const prior = drawPriorState(tc);
        withTempDir((root) => {
          const target = join(root, ".weka", "schema.json");
          if (prior.kind !== "missing") {
            mkdirSync(join(root, ".weka"));
            writeFileSync(target, prior.content);
          }
          const packaged = Buffer.from(readPackagedSchema());
          const alreadyCurrent =
            prior.kind === "text" && prior.content === readPackagedSchema();

          assert.equal(installSchema(root), !alreadyCurrent);
          assert.equal(readFileSync(target).equals(packaged), true);

          const before = statSync(target).mtimeMs;
          assert.equal(installSchema(root), false);
          assert.equal(readFileSync(target).equals(packaged), true);
          assert.equal(statSync(target).mtimeMs, before);
        });
      },
      { testCases: 60 },
    );
  });
});

describe("schema build", () => {
  it("is deterministic and sets $id from the version", () => {
    const version = getVersion();
    const first = JSON.stringify(buildSchema(version, vendoredDevcontainer));
    const second = JSON.stringify(buildSchema(version, vendoredDevcontainer));
    assert.equal(first, second);
    assert.equal(
      buildSchema(version, vendoredDevcontainer)["$id"],
      schemaUrl(version),
    );
  });

  it("the committed schema.json matches the build", () => {
    const expected = `${JSON.stringify(
      buildSchema(getVersion(), vendoredDevcontainer),
      null,
      2,
    )}\n`;
    assert.equal(readFileSync(join(ROOT, "schema.json"), "utf8"), expected);
  });
});
