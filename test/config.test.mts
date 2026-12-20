import assert from "node:assert/strict";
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
  portEnvName,
} from "../src/config.mts";
import { isOlderThan } from "../src/version.mts";
import { drawWekaConfig, semverVersion } from "./support/generators.mts";
import { withTempDir } from "./support/temp.mts";

describe("parseConfigText", () => {
  it("accepts comments and trailing commas", () => {
    const text = `// weka.json
{
  /* the oldest weka allowed */
  "minimumVersion": "0.1.0",
  "ports": {
    "web-app": 3000, // the dev server
    "api": 8080,
  },
}
`;
    const result = parseConfigText(text);
    assert.equal(result.ok, true, result.ok ? "" : result.errors.join("\n"));
    assert.deepEqual(result.ok ? result.config.ports : undefined, {
      "web-app": 3000,
      api: 8080,
    });
  });

  it("reports invalid JSON", () => {
    const result = parseConfigText('{ "minimumVersion": ');
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.errors.join("\n"), /invalid JSON/);
  });

  it("rejects a missing minimumVersion", () => {
    const result = parseConfigText("{}");
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.errors.join("\n"), /minimumVersion/);
  });
});

describe("portEnvName", () => {
  it("turns kebab-case names into upper snake case", () => {
    assert.equal(portEnvName("web-app"), "WEB_APP");
    assert.equal(portEnvName("api"), "API");
    assert.equal(portEnvName("admin-api-v2"), "ADMIN_API_V2");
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
          if (isOlderThan(version, minimum)) {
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
