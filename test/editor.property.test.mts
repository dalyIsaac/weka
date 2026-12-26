import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { parse } from "jsonc-parser";

import { setDockerPath, userSettingsPath } from "../src/editor.mts";
import { withTempDir } from "./support/temp.mts";

const KEY = "dev.containers.dockerPath";

describe("setDockerPath", () => {
  it("adds the setting only when it is missing, and keeps the rest", () => {
    hegel.test((tc) => {
      const others = tc.draw(
        gs.arrays(gs.sampledFrom(["a", "editor.tabSize", "b.c"]), {
          maxSize: 3,
        }),
      );
      const old = tc.draw(gs.sampledFrom([undefined, "docker", ""]));
      const program = tc.draw(gs.text());
      const before: Record<string, unknown> = Object.fromEntries(
        others.map((key) => [key, [key]]),
      );
      if (old !== undefined) before[KEY] = old;
      withTempDir((temp) => {
        const path = join(temp, "User", "settings.json");
        mkdirSync(dirname(path));
        writeFileSync(path, `// mine\n${JSON.stringify(before)}`);
        assert.deepEqual(setDockerPath(path, program), {
          changed: old === undefined,
        });
        const text = readFileSync(path, "utf8");
        assert.ok(text.startsWith("// mine\n"));
        assert.deepEqual(parse(text), { [KEY]: program, ...before });
        assert.deepEqual(setDockerPath(path, "other"), { changed: false });
      });
    });
  });

  it("creates a settings file that is missing", () => {
    withTempDir((temp) => {
      const path = join(temp, "Code", "User", "settings.json");
      assert.deepEqual(setDockerPath(path, "podman"), { changed: true });
      assert.deepEqual(parse(readFileSync(path, "utf8")), { [KEY]: "podman" });
    });
  });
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
