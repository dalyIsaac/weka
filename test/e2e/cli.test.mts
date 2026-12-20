import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { Ajv2020 } from "ajv/dist/2020.js";
import { parse, type ParseError } from "jsonc-parser";
import type { SchemaObject } from "ajv";

import {
  FIXTURE_REPO,
  ROOT_SCHEMA,
  UPGRADE_COMMAND,
  copyFixture,
  emptyRepo,
  ensureBuilt,
  git,
  makeTempDir,
  packageVersion,
  readText,
  removeDir,
  runCli,
  writeText,
} from "./helpers.mts";

const created: string[] = [];

function track(dir: string): string {
  created.push(dir);
  return dir;
}

/** A fixture copy whose weka.json requires `minimumVersion`. */
function fixtureRequiring(minimumVersion: string): string {
  const dir = track(copyFixture());
  const file = join(dir, "weka.json");
  writeText(
    file,
    readText(file).replace(
      '"minimumVersion": "0.1.0"',
      `"minimumVersion": "${minimumVersion}"`,
    ),
  );
  return dir;
}

before(() => {
  ensureBuilt();
});

after(() => {
  for (const dir of created) removeDir(dir);
});

describe("weka init", () => {
  it("creates weka.json, the schema copy, editor settings and .gitattributes", () => {
    const dir = track(emptyRepo());
    const result = runCli(dir, ["init"]);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");

    const config: unknown = parse(readText(join(dir, "weka.json")));
    assert.deepEqual(config, {
      $schema: "./.weka/schema.json",
      minimumVersion: packageVersion(),
    });

    assert.deepEqual(
      readFileSync(join(dir, ".weka", "schema.json")),
      readFileSync(ROOT_SCHEMA),
    );

    const settings: unknown = parse(
      readText(join(dir, ".vscode", "settings.json")),
    );
    assert.deepEqual(settings, {
      "files.associations": {
        "weka.json": "jsonc",
        "*.weka.json": "jsonc",
      },
    });

    assert.match(
      readText(join(dir, ".gitattributes")),
      /^weka\.json linguist-language=JSON-with-Comments$/m,
    );
  });

  it("refuses to overwrite an existing weka.json", () => {
    const dir = track(copyFixture());
    const original = readText(join(dir, "weka.json"));
    const result = runCli(dir, ["init"]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /weka\.json already exists/);
    assert.equal(readText(join(dir, "weka.json")), original);
  });

  it("warns about a committed .devcontainer/devcontainer.json and still succeeds", () => {
    const dir = track(emptyRepo());
    writeText(join(dir, ".devcontainer", "devcontainer.json"), "{}\n");

    const result = runCli(dir, ["init"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stderr,
      /warning: \.devcontainer\/devcontainer\.json already exists/,
    );
    assert.ok(existsSync(join(dir, "weka.json")));
  });
});

describe("weka init output and robustness", () => {
  it("recommends ignoring .weka/ in .gitignore", () => {
    const dir = track(emptyRepo());
    const result = runCli(dir, ["init"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\.gitignore/);
    assert.ok(result.stdout.includes(".weka/"), result.stdout);
  });

  it("tells the user to move a colliding devcontainer.json into the devcontainer section", () => {
    const dir = track(emptyRepo());
    writeText(join(dir, ".devcontainer.json"), "{}\n");

    const result = runCli(dir, ["init"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /into the "devcontainer" section/);
  });

  it("warns, but still succeeds, when .vscode/settings.json is not an object", () => {
    const dir = track(emptyRepo());
    const settings = join(dir, ".vscode", "settings.json");
    writeText(settings, "[1]\n");

    const result = runCli(dir, ["init"]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /warning/);
    assert.ok(existsSync(join(dir, "weka.json")));
    assert.equal(readText(settings), "[1]\n");
  });

  it("ignores a weka.json outside the repository", () => {
    const outer = track(makeTempDir("weka-outer-"));
    writeText(join(outer, "weka.json"), '{ "minimumVersion": "99.0.0" }\n');
    const inner = join(outer, "inner");
    mkdirSync(inner);
    git(inner, ["init", "-q"]);

    const init = runCli(inner, ["init"]);
    assert.equal(init.status, 0, init.stderr);
    assert.ok(existsSync(join(inner, "weka.json")));

    const up = runCli(inner, ["up"]);
    assert.equal(up.status, 1);
    assert.match(up.stderr, /isn't implemented yet/);
    assert.doesNotMatch(up.stderr, /99\.0\.0/);
  });

  it("ignores a weka.json outside the repository for other commands", () => {
    const outer = track(makeTempDir("weka-outer-"));
    writeText(join(outer, "weka.json"), '{ "minimumVersion": "99.0.0" }\n');
    const inner = join(outer, "inner");
    mkdirSync(inner);
    git(inner, ["init", "-q"]);

    const result = runCli(inner, ["ls"]);
    assert.match(result.stderr, /isn't implemented yet/);
    assert.doesNotMatch(result.stderr, /99\.0\.0/);
  });

  it("reports an unreadable weka.json without a stack trace", () => {
    const dir = track(emptyRepo());
    mkdirSync(join(dir, "weka.json"));

    const result = runCli(dir, ["up"]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /weka\.json/);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
  });
});

describe("schema copy", () => {
  it("restores a deleted .weka/schema.json on new", () => {
    const dir = track(copyFixture());
    const target = join(dir, ".weka", "schema.json");
    assert.equal(runCli(dir, ["new"]).status, 1);
    rmSync(target);

    const result = runCli(dir, ["new"]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /isn't implemented yet/);
    assert.deepEqual(readFileSync(target), readFileSync(ROOT_SCHEMA));
  });

  it("restores a deleted .weka/schema.json on up", () => {
    const dir = track(copyFixture());
    const target = join(dir, ".weka", "schema.json");

    const result = runCli(dir, ["up"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /isn't implemented yet/);
    assert.deepEqual(readFileSync(target), readFileSync(ROOT_SCHEMA));

    rmSync(target);
    runCli(dir, ["up"]);
    assert.deepEqual(readFileSync(target), readFileSync(ROOT_SCHEMA));
  });

  it("replaces a corrupted .weka/schema.json on up", () => {
    const dir = track(copyFixture());
    const target = join(dir, ".weka", "schema.json");
    writeText(target, "{ not the schema");

    runCli(dir, ["up"]);

    assert.deepEqual(readFileSync(target), readFileSync(ROOT_SCHEMA));
  });

  it("leaves an up-to-date .weka/schema.json untouched", () => {
    const dir = track(copyFixture());
    const target = join(dir, ".weka", "schema.json");
    writeText(target, readText(ROOT_SCHEMA));
    // An old mtime shows whether up rewrote the file.
    const past = new Date("2000-01-01T00:00:00Z");
    utimesSync(target, past, past);

    runCli(dir, ["up"]);

    assert.equal(statSync(target).mtimeMs, past.getTime());
    assert.equal(readText(target), readText(ROOT_SCHEMA));
  });
});

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function isSchemaObject(value: unknown): value is SchemaObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaObject(value: unknown): SchemaObject {
  if (!isSchemaObject(value)) throw new TypeError("schema is not an object");
  return value;
}

describe("fixture weka.json", () => {
  // The "uri" format isn't checked: ajv-formats has no usable default export
  // under nodenext, and strict: false ignores unknown formats.
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const validate = ajv.compile(schemaObject(readJson(ROOT_SCHEMA)));

  it("is valid JSONC and validates against schema.json", () => {
    const errors: ParseError[] = [];
    const config: unknown = parse(
      readFileSync(join(FIXTURE_REPO, "weka.json"), "utf8"),
      errors,
      { allowTrailingComma: true },
    );
    assert.deepEqual(errors, []);
    assert.equal(validate(config), true, JSON.stringify(validate.errors));
  });

  it("rejects a port name that isn't kebab-case", () => {
    const config = {
      minimumVersion: "0.1.0",
      ports: { Web: 3000 },
    };
    assert.equal(validate(config), false);
  });
});

describe("minimum version", () => {
  for (const command of ["up", "ls", "new"]) {
    it(`refuses 'weka ${command}' when weka.json requires 99.0.0`, () => {
      const dir = fixtureRequiring("99.0.0");
      const result = runCli(dir, [command]);

      assert.equal(result.status, 1);
      assert.match(result.stderr, /99\.0\.0/);
      assert.match(result.stderr, /weka\.json/);
      assert.ok(result.stderr.includes(UPGRADE_COMMAND), result.stderr);
      assert.doesNotMatch(result.stderr, /isn't implemented yet/);
    });
  }

  it("reports the upgrade, not an unknown key, when both apply", () => {
    const dir = track(emptyRepo());
    writeText(
      join(dir, "weka.json"),
      '{ "minimumVersion": "99.0.0", "someFutureKey": true }\n',
    );

    const result = runCli(dir, ["up"]);

    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(UPGRADE_COMMAND), result.stderr);
    assert.doesNotMatch(result.stderr, /someFutureKey/);
  });

  it("does not refresh the schema copy when the version check fails", () => {
    const dir = fixtureRequiring("99.0.0");
    runCli(dir, ["up"]);
    assert.equal(existsSync(join(dir, ".weka", "schema.json")), false);
  });
});

describe("help", () => {
  it("prints the root help for --help", () => {
    const result = runCli(process.cwd(), ["--help"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage: weka <command>/);
    assert.match(result.stdout, /\binit\b/);
  });

  it("prints command help for init --help", () => {
    const result = runCli(process.cwd(), ["init", "--help"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage: weka init/);
  });
});
