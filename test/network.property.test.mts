/** The network allowlist: its hosts, and the script that sets the rules, with stand-ins for iptables and getent. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { DEFAULT_HOSTS, allowedHosts, rulesCommand } from "../src/network.mts";
import { hostName } from "./support/generators.mts";
import { withTempDir } from "./support/temp.mts";

const address = gs.composite((tc) => {
  const octet = gs.integers({ minValue: 0, maxValue: 255 });
  return Array.from({ length: 4 }, () => tc.draw(octet)).join(".");
});

const CHAIN = "WEKA-OUT";
/** Every line that iptables-restore may get. */
const RULE = new RegExp(
  `^-A ${CHAIN}( -o lo| -m conntrack --ctdir REPLY| -d [\\d.]+(/\\d+)?( -p (udp|tcp) --dport 53)?)? -j (ACCEPT|REJECT --reject-with icmp-admin-prohibited)$`,
);

/** Each name has the address that the stand-in for getent gives it. */
const TOOLS = {
  "iptables-restore": 'cat > "$OUT/rules"',
  "ip6tables-restore": 'cat > "$OUT/rules6"',
  iptables: "exit 0",
  ip6tables: "exit 0",
  getent:
    'case $2 in gone*) exit 2 ;; esac; printf "192.0.2.%s STREAM %s\\n192.0.2.%s DGRAM\\n" "${#2}" "$2" "${#2}"',
};

function withRoot(
  fn: (
    run: (
      hosts: readonly string[],
      networks?: readonly string[],
    ) => {
      rules: string[];
      hosts: string;
      missing: string;
    },
    root: string,
  ) => void,
): void {
  withTempDir((root) => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    mkdirSync(join(root, "etc"));
    for (const [name, script] of Object.entries(TOOLS)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    writeFileSync(join(root, "etc/hosts"), "127.0.0.1 localhost\n");
    writeFileSync(
      join(root, "etc/resolv.conf"),
      "nameserver 127.0.0.11\n# ExtServers: [198.51.100.1 host(127.0.0.53)]\nnameserver 198.51.100.2\n",
    );
    fn((names, networks) => {
      const { command, input } = rulesCommand(names, networks, root);
      const [program = "", ...args] = command;
      const PATH = `${bin}${delimiter}${process.env["PATH"]}`;
      const env = { ...process.env, PATH, OUT: root };
      const result = spawnSync(program, args, { input, env, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return {
        rules: readFileSync(join(root, "rules"), "utf8").trim().split("\n"),
        hosts: readFileSync(join(root, "etc/hosts"), "utf8"),
        missing: result.stdout,
      };
    }, root);
  });
}

describe("the allowed hosts", () => {
  it("are the default ones and weka.json's, unless it turns the default ones off", () => {
    hegel.test(
      (tc) => {
        const allow = tc.draw(gs.arrays(hostName(), { maxSize: 4 }));
        const extension = tc.draw(hostName());
        const publisher = extension.split(".")[0];
        const devcontainer = {
          customizations: { vscode: { extensions: [extension] } },
        };
        const all = new Set(allowedHosts({ allow }, devcontainer));
        const expected = [
          ...DEFAULT_HOSTS,
          `${publisher}.gallerycdn.vsassets.io`,
          ...allow,
        ];
        assert.deepEqual(all, new Set(expected));
        const own = allowedHosts({ allow, defaults: false }, devcontainer);
        assert.deepEqual(own, [...new Set(allow)]);
      },
      { testCases: 100 },
    );
    assert.deepEqual(allowedHosts(undefined, undefined), DEFAULT_HOSTS);
    assert.equal(allowedHosts(false, undefined), undefined);
  });
});

describe(
  "the script that sets the rules",
  { skip: process.platform === "win32" ? "needs a POSIX sh" : false },
  () => {
    it("allows only the given hosts, and rejects everything else last", () => {
      hegel.test(
        (tc) => {
          const names = tc.draw(gs.arrays(hostName(), { maxSize: 3 }));
          const ranges = tc.draw(gs.arrays(address, { maxSize: 3 }));
          withRoot((run) => {
            const networks = ["not:10.0.0.1", "net:10.0.0.2/24"];
            const { rules } = run([...names, ...ranges], networks);
            assert.deepEqual(rules.slice(0, 2), [
              "*filter",
              `:${CHAIN} - [0:0]`,
            ]);
            assert.equal(rules.at(-1), "COMMIT");
            const body = rules.slice(2, -1);
            for (const rule of body) assert.match(rule, RULE);
            assert.equal(
              body.at(-1),
              `-A ${CHAIN} -j REJECT --reject-with icmp-admin-prohibited`,
            );
            const targets = body
              .filter((rule) => !rule.includes("--dport"))
              .flatMap((rule) => / -d (\S+) -j ACCEPT/.exec(rule)?.[1] ?? []);
            const expected = [
              ...names.map((name) => `192.0.2.${name.length}`),
              ...ranges,
              "10.0.0.2/24",
            ];
            assert.deepEqual(targets, expected);
            // The gateway is in the network, so its rule has to be first.
            const gateway = body.findIndex((rule) =>
              rule.includes("10.0.0.1 "),
            );
            const network = body.findIndex((rule) =>
              rule.includes("10.0.0.2/"),
            );
            assert.ok(gateway !== -1 && gateway < network);
          });
        },
        { testCases: 25 },
      );
    });

    it("pins the addresses, and keeps the old ones when a lookup fails", () => {
      withRoot((run, root) => {
        const first = run(["a.org", "gone.org"]);
        assert.equal(first.missing, "gone.org\n");
        assert.match(
          first.hosts,
          /^127\.0\.0\.1 localhost\n# BEGIN.*\n192\.0\.2\.5 a\.org\n# END.*\n$/,
        );
        assert.deepEqual(run(["a.org", "gone.org"]), first);

        const known = first.hosts.replace(
          "192.0.2.5 a.org",
          "192.0.2.77 gone.org",
        );
        writeFileSync(join(root, "etc/hosts"), known);
        const kept = run(["gone.org"]);
        assert.equal(kept.missing, "");
        assert.equal(kept.hosts, known);

        assert.equal(run([]).hosts, "127.0.0.1 localhost\n");
      });
    });

    it("lets the name servers answer, also those behind Docker's own", () => {
      withRoot((run) => {
        const servers = run([]).rules.flatMap(
          (rule) => / -d (\S+) -p udp --dport 53 /.exec(rule)?.[1] ?? [],
        );
        assert.deepEqual(servers, ["198.51.100.1", "198.51.100.2"]);
      });
    });
  },
);
