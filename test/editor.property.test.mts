import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { parse } from "jsonc-parser";

import { setDockerPath, userSettingsPath } from "../src/editor.mts";
import { withTempDir } from "./support/temp.mts";

const KEY = "dev.containers.dockerPath";

/** Runs `check` with the path of a settings file that holds `text`. */
function withSettings(text: string, check: (path: string) => void): void {
  withTempDir((temp) => {
    const path = join(temp, "User", "settings.json");
    mkdirSync(dirname(path));
    writeFileSync(path, text);
    check(path);
  });
}

describe("setDockerPath", () => {
  it("only inserts the setting, in the file's own layout", () => {
    hegel.test((tc) => {
      const keys = tc.draw(
        gs.arrays(gs.sampledFrom(["a", "editor.tabSize", "b.c"]), {
          maxSize: 3,
        }),
      );
      const indent = tc.draw(gs.sampledFrom(["", "  ", "    ", "\t"]));
      const eol = tc.draw(gs.sampledFrom(["\n", "\r\n"]));
      const bom = tc.draw(gs.sampledFrom(["", "\uFEFF"]));
      const program = tc.draw(gs.text());
      const before = Object.fromEntries(keys.map((key) => [key, { key }]));
      const json = JSON.stringify(before, null, indent).replaceAll("\n", eol);
      const text = `${bom}// mine${eol}${json}`;
      withSettings(text, (path) => {
        assert.deepEqual(setDockerPath(path, program), { changed: true });
        const after = readFileSync(path, "utf8");
        const start = text.indexOf("{") + 1;
        assert.ok(after.startsWith(text.slice(0, start)));
        assert.ok(after.endsWith(text.slice(start)));
        const added = after.slice(start, start + after.length - text.length);
        const own = keys.length > 0 && indent !== "" ? indent : "    ";
        assert.ok(added.includes(`${own}"${KEY}"`), added);
        assert.deepEqual(parse(after.slice(bom.length)), {
          [KEY]: program,
          ...before,
        });
      });
    });
  });

  it("keeps a value under either name, and warns when it can't work", () => {
    hegel.test((tc) => {
      const key = tc.draw(
        gs.sampledFrom([KEY, "remote.containers.dockerPath"]),
      );
      const [value, works] = tc.draw(
        gs.sampledFrom([
          ["podman", true],
          [process.execPath, true],
          ["docker", false],
          ["", false],
          [null, false],
          [join(process.execPath, "gone"), false],
        ] as const),
      );
      const text = JSON.stringify({ [key]: value });
      withSettings(text, (path) => {
        const result = setDockerPath(path, "other");
        assert.equal(result.changed, false);
        assert.equal(result.warning === undefined, works, result.warning);
        assert.equal(readFileSync(path, "utf8"), text);
      });
    });
  });

  it("adds the setting to a file that is missing, empty or only comments", () => {
    for (const text of [undefined, "", "// mine", "/* mine */\n"]) {
      withTempDir((temp) => {
        const path = join(temp, "Code", "User", "settings.json");
        if (text !== undefined) {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, text);
        }
        assert.deepEqual(setDockerPath(path, "podman"), { changed: true });
        const after = readFileSync(path, "utf8");
        assert.ok(after.startsWith(text ?? ""));
        assert.deepEqual(parse(after), { [KEY]: "podman" });
        assert.deepEqual(readdirSync(dirname(path)), ["settings.json"]);
      });
    }
  });

  it(
    "writes through a link, which stays one",
    { skip: process.platform === "win32" && "symlinks need extra rights" },
    () => {
      withSettings("{}", (path) => {
        const link = `${path}.link`;
        symlinkSync(path, link);
        assert.deepEqual(setDockerPath(link, "podman"), { changed: true });
        assert.ok(lstatSync(link).isSymbolicLink());
        assert.deepEqual(parse(readFileSync(path, "utf8")), {
          [KEY]: "podman",
        });
      });
    },
  );
});

describe("userSettingsPath", () => {
  it("is where VS Code keeps its settings on each platform", () => {
    const rest = ["Code", "User", "settings.json"] as const;
    const cases = [
      ["linux", {}, ["home", ".config"]],
      ["linux", { XDG_CONFIG_HOME: "xdg" }, ["xdg"]],
      ["darwin", {}, ["home", "Library", "Application Support"]],
      ["win32", {}, ["home", "AppData", "Roaming"]],
      ["win32", { APPDATA: "roaming" }, ["roaming"]],
      ["win32", { APPDATA: "roaming", VSCODE_APPDATA: "own" }, ["own"]],
    ] as const;
    for (const [platform, env, folder] of cases) {
      assert.equal(
        userSettingsPath(env, platform, "home"),
        join(...folder, ...rest),
      );
    }
  });
});
