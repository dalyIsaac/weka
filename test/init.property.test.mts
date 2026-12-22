import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { parse, type ParseError } from "jsonc-parser";

import { parseConfigText, stripBom } from "../src/config.mts";
import { run } from "../src/index.mts";
import { objectOrEmpty } from "./support/json.mts";
import { withTempDirAsync } from "./support/temp.mts";

/** A directory weka treats as a repository root, without the cost of `git init`. */
function fakeRepo(dir: string): void {
  mkdirSync(join(dir, ".git"));
}

const GIT_ATTRIBUTE = "weka.json linguist-language=JSON-with-Comments";

/** Lines that can't be mistaken for the weka attribute. */
function unrelatedLines(): gs.PrintableGenerator<string[]> {
  return gs.arrays(gs.fromRegex("[a-z*.]{1,8} text=auto", { fullmatch: true }));
}

/** A JSONC settings object with random keys and comments, as text. */
function drawValidSettings(tc: hegel.TestCase): string {
  const keys = tc.draw(
    gs.arrays(gs.fromRegex("[a-z]{1,6}(\\.[a-z]{1,6})?", { fullmatch: true }), {
      maxSize: 4,
      unique: true,
    }),
  );
  const comment = tc.draw(gs.booleans()) ? "// leading comment\n" : "";
  const trailing = tc.draw(gs.booleans()) ? "," : "";
  const body = keys
    .map((key, i) => `  /* ${i} */ ${JSON.stringify(key)}: ${i}, // note\n`)
    .join("");
  const bom = tc.draw(gs.booleans()) ? "\uFEFF" : "";
  return `${bom}${comment}{\n${body}  "last": true${trailing}\n}\n`;
}

function drawSettings(tc: hegel.TestCase): string {
  const kind = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
  if (kind === 0) return tc.draw(gs.text({ maxSize: 30 }));
  if (kind === 1) {
    return tc.draw(
      gs.sampledFrom([
        "[1]",
        "",
        "null",
        '{ "a": ',
        '{"files.associations": []}',
      ]),
    );
  }
  return drawValidSettings(tc);
}

describe("weka init properties", () => {
  it("never throws on any settings.json, and never loses what was there", async () =>
    hegel.testAsync(
      async (tc) => {
        const content = tc.draw(gs.composite(drawSettings));
        await withTempDirAsync(async (dir) => {
          fakeRepo(dir);
          mkdirSync(join(dir, ".vscode"));
          const path = join(dir, ".vscode", "settings.json");
          writeFileSync(path, content);
          const result = await run(["init"], { cwd: dir });
          assert.equal(result.exitCode, 0, result.stderr);
          assert.equal(existsSync(join(dir, "weka.json")), true);

          const errors: ParseError[] = [];
          // An empty or blank settings file means an empty object.
          const blank = stripBom(content).trim() === "";
          const before: unknown = blank
            ? {}
            : parse(stripBom(content), errors, { allowTrailingComma: true });
          const associations = objectOrEmpty(before)["files.associations"];
          const editable =
            errors.length === 0 &&
            typeof before === "object" &&
            before !== null &&
            !Array.isArray(before) &&
            (associations === undefined ||
              (typeof associations === "object" &&
                associations !== null &&
                !Array.isArray(associations)));
          const after = readFileSync(path);
          if (!editable) {
            assert.equal(after.equals(Buffer.from(content)), true, content);
            assert.match(result.stderr, /warning:/);
            return;
          }
          const text = after.toString("utf8");
          assert.equal(text.startsWith("\uFEFF"), content.startsWith("\uFEFF"));
          const settings = objectOrEmpty(parse(stripBom(text)));
          for (const [key, value] of Object.entries(objectOrEmpty(before))) {
            if (key !== "files.associations") {
              assert.deepEqual(settings[key], value, key);
            }
          }
          const merged = objectOrEmpty(settings["files.associations"]);
          assert.equal(merged["weka.json"], "jsonc");
          assert.equal(merged["*.weka.json"], "jsonc");
          if (content.includes("// leading comment")) {
            assert.ok(text.includes("// leading comment"));
          }
        });
      },
      { testCases: 80 },
    ));

  it("keeps CRLF line endings in .gitattributes and stays idempotent", async () =>
    hegel.testAsync(
      async (tc) => {
        const style = tc.draw(gs.sampledFrom(["\n", "\r\n"]));
        const lines = tc.draw(unrelatedLines());
        const finalNewline = tc.draw(gs.booleans());
        const original =
          lines.join(style) + (finalNewline && lines.length > 0 ? style : "");
        // A file with no line break yet has no style to follow, so it gets "\n".
        const eol = original.includes("\r\n") ? "\r\n" : "\n";
        await withTempDirAsync(async (dir) => {
          fakeRepo(dir);
          const path = join(dir, ".gitattributes");
          writeFileSync(path, original);
          assert.equal((await run(["init"], { cwd: dir })).exitCode, 0);
          const first = readFileSync(path, "utf8");
          assert.equal(first.startsWith(original), true);
          assert.equal(first.endsWith(`${GIT_ATTRIBUTE}${eol}`), true);
          // Every line break uses the file's existing style.
          assert.equal(first.replaceAll("\r\n", "").includes("\r"), false);
          assert.equal(
            first.replaceAll("\r\n", "").includes("\n"),
            eol === "\n",
          );

          rmSync(join(dir, "weka.json"));
          assert.equal((await run(["init"], { cwd: dir })).exitCode, 0);
          assert.equal(readFileSync(path, "utf8"), first);
        });
      },
      { testCases: 60 },
    ));

  it("keeps existing settings and attributes, and adds each association once", async () =>
    hegel.testAsync(async (tc) => {
      const key = tc.draw(
        gs.fromRegex("[a-z]{1,8}\\.[a-z]{1,8}", { fullmatch: true }),
      );
      const value = tc.draw(gs.integers({ minValue: 0, maxValue: 1000 }));
      const lines = tc.draw(unrelatedLines());
      await withTempDirAsync(async (dir) => {
        fakeRepo(dir);
        mkdirSync(join(dir, ".vscode"));
        writeFileSync(
          join(dir, ".vscode", "settings.json"),
          `{\n  // keep me\n  "${key}": ${value},\n}\n`,
        );
        writeFileSync(join(dir, ".gitattributes"), `${lines.join("\n")}\n`);

        const result = await run(["init"], { cwd: dir });
        assert.equal(result.exitCode, 0, result.stderr);

        const settingsText = readFileSync(
          join(dir, ".vscode", "settings.json"),
          "utf8",
        );
        const settings = objectOrEmpty(parse(settingsText));
        assert.equal(settings[key], value);
        assert.ok(settingsText.includes("// keep me"));
        const associations = objectOrEmpty(settings["files.associations"]);
        assert.equal(associations["weka.json"], "jsonc");
        assert.equal(associations["*.weka.json"], "jsonc");

        const attributes = readFileSync(
          join(dir, ".gitattributes"),
          "utf8",
        ).split("\n");
        assert.deepEqual(
          attributes.filter((line) => line !== GIT_ATTRIBUTE && line !== ""),
          lines,
        );
        assert.equal(
          attributes.filter((line) => line === GIT_ATTRIBUTE).length,
          1,
        );
      });
    }));

  it("writes a config that parses and has the running version", async () =>
    hegel.testAsync(async (tc) => {
      const version = tc.draw(
        gs.fromRegex(
          "(0|[1-9][0-9]{0,2})\\.(0|[1-9][0-9]{0,2})\\.(0|[1-9][0-9]{0,2})",
          {
            fullmatch: true,
          },
        ),
      );
      await withTempDirAsync(async (dir) => {
        fakeRepo(dir);
        const result = await run(["init"], { cwd: dir, version });
        assert.equal(result.exitCode, 0, result.stderr);
        const parsed = parseConfigText(
          readFileSync(join(dir, "weka.json"), "utf8"),
        );
        assert.ok(parsed.ok);
        assert.equal(parsed.config.minimumVersion, version);
      });
    }));

  it("writes a template whose commented sections are valid, in any combination", async () =>
    hegel.testAsync(async (tc) => {
      await withTempDirAsync(async (dir) => {
        fakeRepo(dir);
        const result = await run(["init"], { cwd: dir, version: "0.2.0" });
        assert.equal(result.exitCode, 0, result.stderr);
        const lines = readFileSync(join(dir, "weka.json"), "utf8").split("\n");

        // A section goes from `// "key"` to the line that closes it.
        const expected = ["$schema", "minimumVersion"];
        let uncommenting = false;
        const edited = lines.map((line) => {
          const key = /^ {2}\/\/ "(\w+)":/.exec(line)?.[1];
          if (key !== undefined) {
            uncommenting = tc.draw(gs.booleans());
            if (uncommenting) expected.push(key);
          } else if (!/^ {2}\/\/ ( |\})/.test(line)) {
            uncommenting = false;
          }
          return uncommenting ? line.replace("// ", "") : line;
        });

        const parsed = parseConfigText(edited.join("\n"));
        assert.ok(parsed.ok, JSON.stringify(parsed));
        assert.deepEqual(
          Object.keys(parsed.config).toSorted(),
          expected.toSorted(),
        );
        const sections = lines.filter((line) => /^ {2}\/\/ "\w+":/.test(line));
        assert.equal(sections.length, 4);
      });
    }));
});
