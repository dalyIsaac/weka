import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  UPGRADE_COMMAND,
  findConfigFile,
  loadConfig,
  outdatedMessage,
  parseConfigText,
  type ParseResult,
  parseConfigValue,
  portEnvName,
} from "../src/config.mts";
import {
  drawWekaConfig,
  portName,
  semverVersion,
} from "./support/generators.mts";
import { referenceIsOlder } from "./support/semver.mts";
import { withTempDir } from "./support/temp.mts";

/** Adds comments and trailing commas to pretty-printed JSON, without changing its meaning. */
function decorate(text: string, comments: boolean[], commas: boolean): string {
  const lines = text.split("\n");
  const out = lines.map((line, i) => {
    let result = line;
    const next = (lines[i + 1] ?? "").trim();
    const endsValue = !/[,{[]$/.test(line.trimEnd());
    if (commas && endsValue && /^[}\]]/.test(next)) result += ",";
    if (comments[i % comments.length]) result += " // note";
    return result;
  });
  return `// weka.json\n/* the oldest weka allowed */\n${out.join("\n")}\n`;
}

describe("parseConfigText", () => {
  it("parses a config with comments and trailing commas like the plain form", () => {
    hegel.test(
      (tc) => {
        const config = tc.draw(gs.composite(drawWekaConfig));
        const comments = tc.draw(
          gs.arrays(gs.booleans(), { minSize: 1, maxSize: 4 }),
        );
        const commas = tc.draw(gs.booleans());
        const plain = JSON.stringify(config, null, 2);
        const decorated = decorate(plain, comments, commas);
        const expected = parseConfigText(plain);
        assert.equal(expected.ok, true, plain);
        assert.deepEqual(parseConfigText(decorated), expected, decorated);
      },
      { testCases: 100 },
    );
  });

  it("reports invalid JSON", () => {
    const result = parseConfigText('{ "minimumVersion": ');
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.errors.join("\n"), /invalid JSON/);
  });
});

/** Whether `git check-ref-format --branch` accepts `name`. */
function gitAcceptsBranch(name: string): boolean {
  return (
    spawnSync("git", ["check-ref-format", "--branch", name], {
      encoding: "utf8",
      stdio: "ignore",
    }).status === 0
  );
}

describe("defaultBranch", () => {
  it("accepts exactly the names that git check-ref-format --branch accepts", () => {
    hegel.test(
      (tc) => {
        const name = tc.draw(
          gs.oneOf(
            gs.fromRegex("[a-zA-Z0-9./@{}~^:?*\\[\\\\ _\\t-]{0,10}", {
              fullmatch: true,
            }),
            gs.fromRegex("[a-z]{1,4}(/[a-z.-]{1,4}){0,2}", { fullmatch: true }),
          ),
        );
        const result = parseConfigValue({
          minimumVersion: "0.1.0",
          defaultBranch: name,
        });
        assert.equal(result.ok, gitAcceptsBranch(name), JSON.stringify(name));
      },
      { testCases: 200 },
    );
  });

  it("rejects a control character, which git also rejects", () => {
    const name = "feature\u0001x";
    assert.equal(gitAcceptsBranch(name), false);
    assert.equal(
      parseConfigValue({ minimumVersion: "0.1.0", defaultBranch: name }).ok,
      false,
    );
  });
});

describe("portEnvName", () => {
  it("gives upper snake case, and never maps two names to one variable", () => {
    hegel.test(
      (tc) => {
        const name = tc.draw(portName());
        const other = tc.draw(portName());
        const env = portEnvName(name);
        assert.match(env, /^[A-Z][A-Z0-9_]*$/, name);
        assert.ok(!env.includes("-"), name);
        if (name !== other) assert.notEqual(env, portEnvName(other));
      },
      { testCases: 200 },
    );
  });
});

describe("loadConfig", () => {
  it("reports outdated before validating the rest of the file", () => {
    hegel.test(
      (tc) => {
        const version = tc.draw(semverVersion());
        const minimum = tc.draw(semverVersion());
        withTempDir((dir) => {
          writeFileSync(
            join(dir, "weka.json"),
            JSON.stringify({ minimumVersion: minimum, fromTheFuture: [1] }),
          );
          const withVersion = loadConfig(dir, version);
          if (referenceIsOlder(version, minimum)) {
            assert.equal(withVersion.status, "outdated");
            assert.equal(
              withVersion.status === "outdated" && withVersion.minimumVersion,
              minimum,
            );
          } else {
            assert.equal(withVersion.status, "invalid");
          }
          // Without a running version nothing is checked against it.
          assert.equal(loadConfig(dir).status, "invalid");
        });
      },
      { testCases: 60 },
    );
  });

  it("gives the invalid status, not a throw, for an unreadable weka.json", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "weka.json"));
      const result = loadConfig(dir, "1.0.0");
      assert.equal(result.status, "invalid");
      assert.match(
        result.status === "invalid" ? result.errors.join() : "",
        /can't read the file/,
      );
    });
  });

  it("the outdated message names the versions, the file and the upgrade command", () => {
    const message = outdatedMessage("0.1.0", "/r/weka.json", "0.2.0");
    assert.match(message, /weka 0\.1\.0 is older than 0\.2\.0/);
    assert.ok(message.includes("/r/weka.json"));
    assert.ok(message.includes(`Upgrade with: ${UPGRADE_COMMAND}`));
  });
});

describe("parseConfigText robustness", () => {
  it("rejects __proto__ at the top level, under ports and under devcontainer", () => {
    hegel.test(
      (tc) => {
        const config = tc.draw(gs.composite(drawWekaConfig));
        config["ports"] ??= {};
        config["devcontainer"] ??= { image: "x" };
        const where = tc.draw(
          gs.sampledFrom([
            '{"minimumVersion"',
            '"ports":{',
            '"devcontainer":{',
          ]),
        );
        const text = JSON.stringify(config);
        // JSON.stringify can't emit __proto__ as a key, so splice it into the text.
        const injected = text.replace(
          where,
          where.startsWith("{")
            ? '{"__proto__":1,"minimumVersion"'
            : `${where}"__proto__":1,`,
        );
        assert.notEqual(injected, text);
        const result = parseConfigText(injected);
        assert.equal(result.ok, false, injected);
        assert.match(result.ok ? "" : result.errors.join(), /__proto__/);
      },
      { testCases: 60 },
    );
  });

  it("parses a BOM-prefixed config exactly like the same text without it", () => {
    hegel.test(
      (tc) => {
        const config = tc.draw(gs.composite(drawWekaConfig));
        const text = JSON.stringify(config, null, 2);
        const plain = parseConfigText(text);
        assert.equal(plain.ok, true, text);
        assert.deepEqual(parseConfigText(`\uFEFF${text}`), plain);
      },
      { testCases: 60 },
    );
  });
});

describe("findConfigFile", () => {
  /** Nested folders `outer/repo/d0/d1/...`, with `repo` a repository root. */
  it("never looks above the repository root", () => {
    hegel.test(
      (tc) => {
        const depth = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));
        // Which of repo, d0, ... have a weka.json; outer always does.
        const has = Array.from({ length: depth + 1 }, () =>
          tc.draw(gs.booleans()),
        );
        withTempDir((outer) => {
          writeFileSync(join(outer, "weka.json"), "{}");
          const repo = join(outer, "repo");
          mkdirSync(join(repo, ".git"), { recursive: true });
          const dirs = [repo];
          for (let i = 0; i < depth; i++) {
            dirs.push(join(dirs[i] ?? repo, `d${i}`));
          }
          mkdirSync(dirs[depth] ?? repo, { recursive: true });
          dirs.forEach((dir, i) => {
            if (has[i]) writeFileSync(join(dir, "weka.json"), "{}");
          });

          const found = findConfigFile(dirs[depth] ?? repo);
          const nearest = has.lastIndexOf(true);
          assert.equal(
            found === undefined ? undefined : resolve(found),
            nearest === -1
              ? undefined
              : resolve(join(dirs[nearest] ?? repo, "weka.json")),
          );
        });
      },
      { testCases: 60 },
    );
  });

  it("outside a repository only looks in the starting folder", () => {
    withTempDir((outer) => {
      writeFileSync(join(outer, "weka.json"), "{}");
      const inner = join(outer, "a");
      mkdirSync(inner);
      assert.equal(findConfigFile(inner), undefined);
      assert.ok(findConfigFile(outer) !== undefined);
    });
  });
});

/** Validates a weka.json whose devcontainer section is `value`, plus an image. */
function parseSection(value: Record<string, unknown>): ParseResult {
  return parseConfigValue({
    minimumVersion: "0.1.0",
    devcontainer: { image: "node:22", ...value },
  });
}

describe("devcontainer runArgs and containerEnv that weka owns", () => {
  it("rejects a runArgs entry that sets the container name", () => {
    for (const runArgs of [["--name", "x"], ["--name=x"], ["--name"]]) {
      const result = parseSection({ runArgs });
      assert.equal(result.ok, false, JSON.stringify(runArgs));
      assert.match(
        result.ok ? "" : result.errors.join("\n"),
        /weka names each worktree's container, so 'name' can't be set/,
      );
    }
  });

  it("rejects a runArgs entry that publishes a port, in each spelling", () => {
    for (const runArgs of [
      ["-p", "3000:3000"],
      ["-p3000:3000"],
      ["--publish", "3000:3000"],
      ["--publish=3000:3000"],
      ["-P"],
      ["--publish-all"],
    ]) {
      const result = parseSection({ runArgs });
      assert.equal(result.ok, false, JSON.stringify(runArgs));
      assert.match(
        result.ok ? "" : result.errors.join("\n"),
        /weka manages ports; declare them in the top-level 'ports' section/,
      );
    }
  });

  it("rejects a runArgs label that sets a weka key, in each spelling", () => {
    for (const runArgs of [
      ["--label", "weka.repo=x"],
      ["--label", "weka.worktree=x"],
      ["--label=weka.repo=x"],
      ["-l", "weka.worktree=x"],
      ["-lweka.repo=x"],
      ["--label", "weka.config=x"],
    ]) {
      const result = parseSection({ runArgs });
      assert.equal(result.ok, false, JSON.stringify(runArgs));
      assert.match(
        result.ok ? "" : result.errors.join("\n"),
        /weka sets the weka\.repo, weka\.worktree and weka\.config labels itself/,
      );
    }
  });

  it("rejects combined short publish flags and bare weka label keys", () => {
    for (const runArgs of [
      ["-dP"],
      ["-dp8080:80"],
      ["-Pd"],
      ["-itP"],
      ["--label", "weka.repo"],
      ["--label=weka.worktree"],
    ]) {
      assert.equal(
        parseSection({ runArgs }).ok,
        false,
        JSON.stringify(runArgs),
      );
    }
  });

  it("rejects runArgs that set a weka port variable through -e or --env", () => {
    for (const runArgs of [
      ["-e", "WEKA_PORT_WEB=1"],
      ["--env=WEKA_PORT_WEB=1"],
      ["-eWEKA_HOST_PORT_X=1"],
      ["--env", "WEKA_HOST_PORT_X=1"],
    ]) {
      const result = parseSection({ runArgs });
      assert.equal(result.ok, false, JSON.stringify(runArgs));
      assert.match(
        result.ok ? "" : result.errors.join("\n"),
        /weka sets WEKA_PORT_<NAME> and WEKA_HOST_PORT_<NAME> from the top-level 'ports' section/,
      );
    }
  });

  it("accepts boolean short flags, -e with other variables, and --privileged", () => {
    assert.equal(parseSection({ runArgs: ["-it"] }).ok, true);
    assert.equal(parseSection({ runArgs: ["-d"] }).ok, true);
    assert.equal(parseSection({ runArgs: ["-eFOOP=1"] }).ok, true);
    assert.equal(parseSection({ runArgs: ["-e", "P=1"] }).ok, true);
    assert.equal(parseSection({ runArgs: ["--privileged"] }).ok, true);
  });

  it("reports each conflict at the field it is in", () => {
    const result = parseSection({
      runArgs: ["--rm", "-p", "3000:3000"],
      containerEnv: { WEKA_PORT_WEB: "1" },
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.ok ? [] : result.errors, [
      "devcontainer.runArgs.1: weka manages ports; declare them in the top-level 'ports' section",
      "devcontainer.containerEnv.WEKA_PORT_WEB: weka sets WEKA_PORT_<NAME> and WEKA_HOST_PORT_<NAME> from the top-level 'ports' section",
    ]);
  });

  it("rejects WEKA_DEVCONTAINER in containerEnv and runArgs", () => {
    for (const section of [
      { containerEnv: { WEKA_DEVCONTAINER: "0" } },
      { runArgs: ["-e", "WEKA_DEVCONTAINER=0"] },
    ]) {
      const result = parseSection(section);
      assert.match(
        result.ok ? "" : result.errors.join("\n"),
        /weka sets WEKA_DEVCONTAINER itself/,
      );
    }
  });

  it("rejects a containerEnv key in weka's port namespace", () => {
    for (const key of ["WEKA_PORT_WEB", "WEKA_HOST_PORT_WEB"]) {
      const result = parseSection({ containerEnv: { [key]: "1" } });
      assert.equal(result.ok, false, key);
      assert.match(
        result.ok ? "" : result.errors.join("\n"),
        /weka sets WEKA_PORT_<NAME> and WEKA_HOST_PORT_<NAME> from the top-level 'ports' section/,
      );
    }
  });

  it("accepts runArgs and containerEnv that weka doesn't own", () => {
    const result = parseSection({
      runArgs: [
        "--rm",
        "--label",
        "team=core",
        "--label",
        "weka.other=1",
        "-l",
        "team=core",
        "-lweka.other=1",
        "--privileged",
      ],
      containerEnv: { WEKA_OTHER: "1", PORT: "80" },
    });
    assert.equal(result.ok, true);
  });

  it("ignores a runArgs or containerEnv of the wrong shape, for the dev container CLI to report", () => {
    assert.equal(parseSection({ runArgs: "--name x" }).ok, true);
    assert.equal(parseSection({ containerEnv: ["WEKA_PORT_WEB"] }).ok, true);
  });
});
