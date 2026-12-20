import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { parse } from "jsonc-parser";

import { LOCAL_SCHEMA_PATH, parseConfigText } from "../src/config.mts";
import { getVersion, run } from "../src/index.mts";
import { readPackagedSchema } from "../src/schema.mts";
import { objectOrEmpty } from "./support/json.mts";
import { gitInit, withTempDir } from "./support/temp.mts";

const GIT_ATTRIBUTE = "weka.json linguist-language=JSON-with-Comments";

describe("weka init", () => {
  it("writes weka.json, the schema copy and editor settings", () => {
    withTempDir((dir) => {
      gitInit(dir);
      const result = run(["init"], { cwd: dir });
      assert.equal(result.exitCode, 0, result.stderr);

      const text = readFileSync(join(dir, "weka.json"), "utf8");
      const parsed = parseConfigText(text);
      assert.ok(parsed.ok, text);
      assert.equal(parsed.config.minimumVersion, getVersion());
      assert.equal(
        objectOrEmpty(parse(text))["$schema"],
        "./.weka/schema.json",
      );

      const schemaPath = join(dir, LOCAL_SCHEMA_PATH);
      assert.equal(readFileSync(schemaPath, "utf8"), readPackagedSchema());

      const settings = objectOrEmpty(
        parse(readFileSync(join(dir, ".vscode", "settings.json"), "utf8")),
      );
      const associations = objectOrEmpty(settings["files.associations"]);
      assert.equal(associations["weka.json"], "jsonc");
      assert.equal(associations["*.weka.json"], "jsonc");

      const attributes = readFileSync(join(dir, ".gitattributes"), "utf8");
      assert.ok(attributes.split("\n").includes(GIT_ATTRIBUTE));
    });
  });

  it("merges into existing settings and keeps their comments", () => {
    withTempDir((dir) => {
      gitInit(dir);
      mkdirSync(join(dir, ".vscode"));
      writeFileSync(
        join(dir, ".vscode", "settings.json"),
        `// Editor settings\n{\n  // Keep tabs\n  "editor.insertSpaces": true,\n}\n`,
      );
      assert.equal(run(["init"], { cwd: dir }).exitCode, 0);

      const text = readFileSync(join(dir, ".vscode", "settings.json"), "utf8");
      assert.match(text, /\/\/ Editor settings/);
      assert.match(text, /\/\/ Keep tabs/);
      const settings = objectOrEmpty(parse(text));
      assert.equal(settings["editor.insertSpaces"], true);
      assert.deepEqual(settings["files.associations"], {
        "weka.json": "jsonc",
        "*.weka.json": "jsonc",
      });
    });
  });

  it("appends the .gitattributes line once", () => {
    withTempDir((dir) => {
      gitInit(dir);
      writeFileSync(join(dir, ".gitattributes"), "*.png binary");
      assert.equal(run(["init"], { cwd: dir }).exitCode, 0);

      const lines = readFileSync(join(dir, ".gitattributes"), "utf8").split(
        "\n",
      );
      assert.deepEqual(
        lines.filter((line) => line === GIT_ATTRIBUTE),
        [GIT_ATTRIBUTE],
      );
      assert.equal(lines[0], "*.png binary");
    });
  });

  it("fails when run twice", () => {
    withTempDir((dir) => {
      gitInit(dir);
      assert.equal(run(["init"], { cwd: dir }).exitCode, 0);
      const second = run(["init"], { cwd: dir });
      assert.equal(second.exitCode, 1);
      assert.match(second.stderr, /already exists/);
    });
  });

  it("fails outside a git repository", () => {
    withTempDir((dir) => {
      const result = run(["init"], { cwd: dir });
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /not inside a git repository/);
      assert.equal(existsSync(join(dir, "weka.json")), false);
    });
  });

  it("warns about an existing .devcontainer/devcontainer.json", () => {
    withTempDir((dir) => {
      gitInit(dir);
      mkdirSync(join(dir, ".devcontainer"));
      writeFileSync(join(dir, ".devcontainer", "devcontainer.json"), "{}\n");
      const result = run(["init"], { cwd: dir });
      assert.equal(result.exitCode, 0);
      assert.match(
        result.stderr,
        /warning: \.devcontainer\/devcontainer\.json already exists/,
      );
    });
  });
});

describe("weka init failure modes", () => {
  const BAD_SETTINGS = ["[1]", '{ "a": ', '{"files.associations": []}'];
  for (const content of BAD_SETTINGS) {
    it(`leaves .vscode/settings.json alone when it is ${JSON.stringify(content)}`, () => {
      withTempDir((dir) => {
        gitInit(dir);
        mkdirSync(join(dir, ".vscode"));
        const path = join(dir, ".vscode", "settings.json");
        writeFileSync(path, content);
        const result = run(["init"], { cwd: dir });
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(readFileSync(path, "utf8"), content);
        assert.match(
          result.stderr,
          /warning: left \.vscode\/settings\.json alone/,
        );
        assert.equal(existsSync(join(dir, "weka.json")), true);
      });
    });
  }

  it("keeps a byte order mark in settings.json", () => {
    withTempDir((dir) => {
      gitInit(dir);
      mkdirSync(join(dir, ".vscode"));
      const path = join(dir, ".vscode", "settings.json");
      writeFileSync(path, '\uFEFF{\n  "a": 1\n}\n');
      assert.equal(run(["init"], { cwd: dir }).exitCode, 0);
      const text = readFileSync(path, "utf8");
      assert.ok(text.startsWith("\uFEFF{"));
      assert.equal(text.indexOf("\uFEFF", 1), -1);
      const settings = objectOrEmpty(parse(text.slice(1)));
      assert.equal(settings["a"], 1);
      assert.equal(
        objectOrEmpty(settings["files.associations"])["weka.json"],
        "jsonc",
      );
    });
  });

  it("recommends gitignoring .weka/ on stdout", () => {
    withTempDir((dir) => {
      gitInit(dir);
      const result = run(["init"], { cwd: dir });
      assert.match(result.stdout, /\.gitignore/);
      assert.ok(result.stdout.includes(".weka/"));
    });
  });
});

describe("schema refresh", () => {
  for (const command of ["up", "new"]) {
    it(`${command} restores a missing schema copy`, () => {
      withTempDir((dir) => {
        gitInit(dir);
        assert.equal(run(["init"], { cwd: dir }).exitCode, 0);
        const schemaPath = join(dir, LOCAL_SCHEMA_PATH);
        rmSync(schemaPath);

        const result = run([command], { cwd: dir });
        assert.equal(result.exitCode, 1);
        assert.match(result.stderr, /isn't implemented yet/);
        assert.equal(readFileSync(schemaPath, "utf8"), readPackagedSchema());
      });
    });

    it(`${command} restores a corrupt schema copy`, () => {
      withTempDir((dir) => {
        gitInit(dir);
        assert.equal(run(["init"], { cwd: dir }).exitCode, 0);
        const schemaPath = join(dir, LOCAL_SCHEMA_PATH);
        writeFileSync(schemaPath, "not json");

        assert.equal(run([command], { cwd: dir }).exitCode, 1);
        assert.equal(readFileSync(schemaPath, "utf8"), readPackagedSchema());
      });
    });
  }
});
