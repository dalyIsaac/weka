/**
 * The network allowlist against the real `docker` and `devcontainer`. They run
 * only with WEKA_REAL_CONTAINERS=1 (see CONTRIBUTING.md), and remove only the
 * containers that carry the temporary repository's own label. A server on this
 * machine stands in for a host on the internet.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { LABEL_REPO } from "../../src/devcontainer-config.mts";
import { exec } from "../../src/exec.mts";
import { shortHash } from "../../src/names.mts";
import { canonicalPath } from "../../src/paths.mts";
import {
  DIST_CLI,
  FIXTURE_REPO,
  ensureBuilt,
  makeTempDir,
  removeDir,
  writeText,
} from "../e2e/helpers.mts";
import { isolatedGitEnv } from "../support/git-env.mts";
import { createRepoTemplate } from "../support/repo-template.mts";

const ENABLED = process.env["WEKA_REAL_CONTAINERS"] === "1";
const SKIP_REASON =
  "needs a real container engine; set WEKA_REAL_CONTAINERS=1 to run";

const IMAGE = "mcr.microsoft.com/devcontainers/base:ubuntu";
/** The name that containers have for this machine. */
const HOST = "weka-host.test";
const SERVER =
  "const s = require('node:http').createServer((_, r) => r.end('reached')); s.listen(0, '0.0.0.0', () => console.log(s.address().port));";
/** A web server that needs only perl, which the image has. */
const DB =
  'use IO::Socket; $s = IO::Socket::INET->new(LocalPort => 80, Listen => 5, ReuseAddr => 1) or die; while ($c = $s->accept) { while (<$c>) { last if /^\\s*$/ } print $c "HTTP/1.0 200 OK\\r\\n\\r\\ndb"; close $c }';

const configure = (
  worktree: string,
  network: unknown,
  devcontainer: Record<string, unknown>,
): void => {
  writeText(
    join(worktree, "weka.json"),
    JSON.stringify({
      minimumVersion: "0.1.0",
      network,
      devcontainer: { remoteUser: "vscode", ...devcontainer },
    }),
  );
};

describe(
  "the network allowlist with real containers",
  { skip: ENABLED ? false : SKIP_REASON, timeout: 900_000 },
  () => {
    const id = randomBytes(6).toString("hex");
    let dir: string;
    let clone: string;
    let repoLabel: string;
    let server: ChildProcess;
    let url: string;

    const weka = (worktree: string, ...args: string[]) => {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [DIST_CLI, ...args],
        {
          cwd: worktree,
          env: { ...isolatedGitEnv(), WEKA_STATE_DIR: join(dir, "state") },
          encoding: "utf8",
          timeout: 480_000,
        },
      );
      return { status, stdout, stderr };
    };

    const up = (worktree: string, ...args: string[]): void => {
      const { status, stderr } = weka(worktree, "up", ...args);
      assert.equal(status, 0, stderr);
    };

    const inside = (worktree: string, script: string): string => {
      const args = ["exec", "--", "sh", "-c", script];
      const { status, stdout, stderr } = weka(worktree, ...args);
      assert.equal(status, 0, stderr);
      return stdout.trim();
    };

    /** What the container gets from this machine's server. */
    const reach = (worktree: string, address = url): string =>
      inside(worktree, `curl -s -m 5 ${address} || echo blocked`);

    const addWorktree = (name: string): string => {
      const worktree = join(`${clone}.worktrees`, `${name}-${id}`);
      const added = exec(
        "git",
        ["worktree", "add", "-q", "-b", `${name}-${id}`, worktree],
        { cwd: clone, env: isolatedGitEnv() },
      );
      assert.ok(added.ok, added.stderr);
      return worktree;
    };

    before(async () => {
      ensureBuilt();
      dir = makeTempDir("weka-real-");
      const template = createRepoTemplate({ fixture: FIXTURE_REPO });
      ({ clone } = template.cloneTemplate(dir));
      template.dispose();
      repoLabel = `${LABEL_REPO}=${shortHash(canonicalPath(clone))}`;
      // A process of its own, because the tests block this one.
      server = spawn(process.execPath, ["-e", SERVER], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      const [port] = await once(server.stdout!, "data");
      url = `http://${HOST}:${String(port).trim()}`;
    });

    after(() => {
      server?.kill();
      if (repoLabel !== undefined) {
        const filter = ["ps", "-aq", "--filter", `label=${repoLabel}`];
        const ids = exec("docker", filter).stdout;
        if (ids !== "") exec("docker", ["rm", "-f", ...ids.split(/\r?\n/)]);
      }
      if (dir !== undefined) removeDir(dir);
    });

    it("limits an image's container before its commands run, and after a restart", () => {
      const worktree = addWorktree("image");
      const devcontainer = {
        image: IMAGE,
        runArgs: [`--add-host=${HOST}:host-gateway`],
        postCreateCommand: `curl -s -m 5 ${url} > /tmp/setup || echo blocked > /tmp/setup`,
      };
      configure(worktree, undefined, devcontainer);
      up(worktree);
      assert.equal(inside(worktree, "cat /tmp/setup"), "blocked");
      assert.equal(reach(worktree), "blocked");
      // Not even root in the container can change the rules, or get around them with raw packets.
      const root =
        "sudo iptables -F 2>/dev/null || echo refused; grep CapBnd /proc/self/status";
      const [refused, bounding = ""] = inside(worktree, root).split("\n");
      assert.equal(refused, "refused");
      const rights = BigInt(`0x${bounding.replace(/^.*\s/, "")}`);
      const NET_RAW = 13n;
      assert.equal((rights >> NET_RAW) & 1n, 0n);

      configure(worktree, { allow: [HOST] }, devcontainer);
      up(worktree);
      assert.equal(reach(worktree), "reached");

      configure(worktree, { defaults: false }, devcontainer);
      up(worktree);
      assert.equal(reach(worktree), "blocked");
      const ids = exec("docker", [
        "ps",
        "-q",
        "--filter",
        `label=${repoLabel}`,
      ]);
      assert.ok(exec("docker", ["restart", "-t", "0", ids.stdout]).ok);
      assert.equal(reach(worktree), "blocked");

      configure(worktree, false, devcontainer);
      up(worktree, "--yes");
      assert.equal(inside(worktree, "cat /tmp/setup"), "reached");
      assert.equal(reach(worktree), "reached");
    });

    it("lets a Compose service reach the other services, but not the host", () => {
      const worktree = addWorktree("compose");
      configure(worktree, undefined, {
        dockerComposeFile: "compose.yml",
        service: "app",
        workspaceFolder: "/workspaces/app",
      });
      const services = {
        app: {
          image: IMAGE,
          command: "sleep infinity",
          init: true,
          extra_hosts: [`${HOST}:host-gateway`],
        },
        db: {
          image: IMAGE,
          command: ["perl", "-e", DB.replaceAll("$", "$$$$")],
        },
      };
      writeText(
        join(worktree, ".devcontainer", "compose.yml"),
        JSON.stringify({ services }),
      );
      up(worktree);
      assert.equal(reach(worktree, "http://db"), "db");
      assert.equal(reach(worktree), "blocked");
    });

    it("refuses the host's network, and leaves its rules alone", () => {
      const worktree = addWorktree("host");
      configure(worktree, undefined, {
        image: IMAGE,
        runArgs: ["--network=host"],
      });
      const { status, stderr } = weka(worktree, "up");
      assert.equal(status, 1);
      assert.match(stderr, /can't limit a dev container that uses the host's/);
      const label = `label=${LABEL_REPO.replace("repo", "worktree")}=host-${id}`;
      const running = exec("docker", ["ps", "-q", "--filter", label]);
      assert.equal(running.stdout, "");
    });
  },
);
