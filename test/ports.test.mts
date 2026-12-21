import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import {
  breakStaleLock,
  heldPorts,
  isPortFree,
  readRegistry,
  registryPath,
  releasePorts,
  reservePorts,
  stateDir,
  withLock,
} from "../src/ports.mts";
import { withTempDir, withTempDirAsync } from "./support/temp.mts";

const RANGE = { min: 30000, max: 30199 };

function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new TypeError("expected a value");
  return value;
}
const CHILD = fileURLToPath(
  new URL("./support/reserve-ports-child.mts", import.meta.url),
);

describe("stateDir", () => {
  it("prefers WEKA_STATE_DIR, then the platform's usual place", () => {
    assert.equal(stateDir({ WEKA_STATE_DIR: "/x" }, "linux", "/h"), "/x");
    assert.equal(
      stateDir({ XDG_STATE_HOME: "/s" }, "linux", "/h"),
      join("/s", "weka"),
    );
    assert.equal(
      stateDir({}, "darwin", "/h"),
      join("/h", ".local", "state", "weka"),
    );
    assert.equal(
      stateDir({ LOCALAPPDATA: "C:\\L" }, "win32", "C:\\h"),
      join("C:\\L", "weka"),
    );
  });
});

describe("reservePorts", () => {
  it("keeps a worktree's ports across calls and releases them", async () => {
    await withTempDirAsync(async (dir) => {
      const key = { repo: "/r", worktree: "a" };
      const first = await reservePorts(
        key,
        { web: 3000, api: 8080 },
        { dir, range: RANGE },
      );
      const again = await reservePorts(
        key,
        { web: 3000, api: 8080 },
        { dir, range: RANGE },
      );
      assert.deepEqual(again, first);
      assert.deepEqual(heldPorts(key, { dir }), first);
      await releasePorts(key, { dir });
      assert.deepEqual(heldPorts(key, { dir }), {});
    });
  });

  it("skips ports that something is using", async () => {
    await withTempDirAsync(async (dir) => {
      const key = { repo: "/r", worktree: "a" };
      const first = defined(
        Object.values(
          await reservePorts(key, { web: 3000 }, { dir, range: RANGE }),
        )[0],
      );
      await releasePorts(key, { dir });
      const server = createServer();
      await new Promise<void>((resolve) =>
        server.listen(first, "127.0.0.1", resolve),
      );
      try {
        assert.equal(await isPortFree(first), false);
        const [second] = Object.values(
          await reservePorts(key, { web: 3000 }, { dir, range: RANGE }),
        );
        assert.notEqual(second, first);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  it("keeps a held port even while something (its own container) listens on it", async () => {
    await withTempDirAsync(async (dir) => {
      const key = { repo: "/r", worktree: "a" };
      const [port] = Object.values(
        await reservePorts(key, { web: 3000 }, { dir, range: RANGE }),
      );
      const server = createServer();
      await new Promise<void>((resolve) =>
        server.listen(port, "127.0.0.1", resolve),
      );
      try {
        const again = await reservePorts(
          key,
          { web: 3000 },
          { dir, range: RANGE },
        );
        assert.deepEqual(Object.values(again), [port]);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  it("checks a port held for a dropped name before giving it to another name", async () => {
    await withTempDirAsync(async (dir) => {
      const key = { repo: "/r", worktree: "a" };
      const [held] = Object.values(
        await reservePorts(key, { web: 3000 }, { dir, range: RANGE }),
      );
      const port = defined(held);
      // `web` is dropped and only `port` is left in range; something else is listening on it.
      await assert.rejects(
        reservePorts(
          key,
          { admin: 4000 },
          {
            dir,
            range: { min: port, max: port },
            isFree: async () => false,
          },
        ),
        /no free host port/,
      );
      assert.deepEqual(heldPorts(key, { dir }), { web: port });
    });
  });

  it("reports a corrupt registry instead of overwriting it", async () => {
    await withTempDirAsync(async (dir) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(registryPath(dir), "{not json");
      await assert.rejects(
        reservePorts(
          { repo: "/r", worktree: "a" },
          { web: 1 },
          { dir, range: RANGE },
        ),
        /isn't valid JSON/,
      );
      assert.equal(readFileSync(registryPath(dir), "utf8"), "{not json");
    });
  });

  it("never hands out the same port to parallel weka processes", async () => {
    await withTempDirAsync(async (dir) => {
      const count = 8;
      const runs = Array.from(
        { length: count },
        (_, i) =>
          new Promise<Record<string, number>>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              [CHILD, dir, `wt-${i}`, String(RANGE.min), String(RANGE.max)],
              { stdio: ["ignore", "pipe", "inherit"] },
            );
            let out = "";
            child.stdout.on("data", (chunk) => (out += String(chunk)));
            child.on("error", reject);
            child.on("close", (code) => {
              if (code !== 0) reject(new Error(`child ${i} exited ${code}`));
              else
                resolve(
                  z.record(z.string(), z.number()).parse(JSON.parse(out)),
                );
            });
          }),
      );
      const results = await Promise.all(runs);
      const ports = results.flatMap((r) => Object.values(r));
      assert.equal(ports.length, count * 2);
      assert.equal(
        new Set(ports).size,
        ports.length,
        "a port was handed out twice",
      );
      const saved = new Set(
        readRegistry(registryPath(dir)).map((entry) => entry.hostPort),
      );
      for (const port of ports) {
        assert.ok(saved.has(port), `port ${port} is missing from the registry`);
      }
    });
  });
});

function registryEntry(name: string, hostPort: number) {
  return { repo: "/r", worktree: "a", name, hostPort };
}

function denied(code: string): Error {
  return Object.assign(new Error(`${code}: injected`), { code });
}

describe("readRegistry duplicates", () => {
  it("rejects a registry that lists one host port twice", async () => {
    await withTempDirAsync(async (dir) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        registryPath(dir),
        JSON.stringify({
          version: 1,
          entries: [registryEntry("web", 20001), registryEntry("api", 20001)],
        }),
      );
      assert.throws(
        () => readRegistry(registryPath(dir)),
        /isn't a valid weka port registry \(duplicate host port 20001\); delete it to start again/,
      );
    });
  });

  it("rejects a registry that lists one (repo, worktree, name) twice", async () => {
    await withTempDirAsync(async (dir) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        registryPath(dir),
        JSON.stringify({
          version: 1,
          entries: [registryEntry("web", 20001), registryEntry("web", 20002)],
        }),
      );
      assert.throws(
        () => readRegistry(registryPath(dir)),
        /isn't a valid weka port registry \(duplicate entry for \/r, a, web\); delete it to start again/,
      );
    });
  });
});

describe("withLock fault handling", () => {
  it("retries a mkdir that fails with EPERM, then takes the lock", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      let calls = 0;
      const ops = {
        mkdirSync: (path: string) => {
          calls++;
          if (calls <= 2) throw denied("EPERM");
          mkdirSync(path);
        },
      };
      assert.equal(await withLock(lock, async () => "ok", { ops }), "ok");
      assert.equal(calls, 3);
      assert.equal(existsSync(lock), false);
    });
  });

  it("retries EACCES and EBUSY from mkdir too", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      const codes = ["EACCES", "EBUSY"];
      let calls = 0;
      const ops = {
        mkdirSync: (path: string) => {
          const code = codes[calls];
          calls++;
          if (code !== undefined) throw denied(code);
          mkdirSync(path);
        },
      };
      assert.equal(await withLock(lock, async () => "ok", { ops }), "ok");
      assert.equal(calls, 3);
    });
  });

  it("gives up with the timeout error when mkdir keeps failing with EPERM", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      const ops = {
        mkdirSync: () => {
          throw denied("EPERM");
        },
      };
      await assert.rejects(
        withLock(lock, async () => "never", { ops, timeoutMs: 50 }),
        /timed out waiting for the lock/,
      );
    });
  });

  it("does not delete anything when the stale-lock rename fails with a busy code", () => {
    withTempDir((dir) => {
      for (const code of ["EPERM", "EACCES", "EBUSY", "ENOENT"]) {
        const lock = join(dir, `l-${code}`);
        mkdirSync(lock);
        writeFileSync(join(lock, "owner"), "dead-process");
        const old = new Date(Date.now() - 60_000);
        utimesSync(lock, old, old);
        breakStaleLock(lock, "dead-process", undefined, {
          renameSync: () => {
            throw denied(code);
          },
        });
        assert.equal(readFileSync(join(lock, "owner"), "utf8"), "dead-process");
        assert.deepEqual(
          readdirSync(dir).filter((name) =>
            name.startsWith(`l-${code}.stale-`),
          ),
          [],
        );
      }
    });
  });

  it("removes old .stale-* leftovers at acquire time and keeps fresh ones", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      const oldLeftover = join(dir, "l.stale-old");
      const freshLeftover = join(dir, "l.stale-fresh");
      const unrelated = join(dir, "other.stale-old");
      for (const path of [oldLeftover, unrelated]) {
        mkdirSync(path);
        const old = new Date(Date.now() - 60_000);
        utimesSync(path, old, old);
      }
      mkdirSync(freshLeftover);
      assert.equal(await withLock(lock, async () => "ok"), "ok");
      assert.equal(existsSync(oldLeftover), false);
      assert.equal(existsSync(freshLeftover), true);
      assert.equal(existsSync(unrelated), true);
    });
  });
});

describe("withLock", () => {
  it("runs one holder at a time", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      let active = 0;
      let max = 0;
      await Promise.all(
        Array.from({ length: 5 }, () =>
          withLock(lock, async () => {
            active++;
            max = Math.max(max, active);
            await new Promise((resolve) => setTimeout(resolve, 10));
            active--;
          }),
        ),
      );
      assert.equal(max, 1);
    });
  });

  it("releases the lock when the function throws", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      await assert.rejects(
        withLock(lock, async () => {
          throw new Error("boom");
        }),
        /boom/,
      );
      assert.equal(await withLock(lock, async () => "ok"), "ok");
    });
  });

  it("recovers a stale lock left by a process that died", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      mkdirSync(lock);
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
      assert.equal(await withLock(lock, async () => "ok"), "ok");
      assert.equal(existsSync(lock), false);
    });
  });

  it("does not break a live lock whose holder keeps refreshing it past the stale age", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      // The holder runs for more than twice staleMs, so only its heartbeat keeps the lock fresh.
      const options = { staleMs: 600, timeoutMs: 10_000 };
      let active = 0;
      let max = 0;
      const holder = withLock(
        lock,
        async () => {
          active++;
          max = Math.max(max, active);
          await new Promise((resolve) => setTimeout(resolve, 1_500));
          active--;
        },
        options,
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      await withLock(
        lock,
        async () => {
          active++;
          max = Math.max(max, active);
          active--;
        },
        options,
      );
      await holder;
      assert.equal(max, 1, "a second caller entered while the holder was live");
    });
  });

  it("recovers a crashed lock, which nothing refreshes, within the timeout", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), "crashed-process");
      const started = Date.now();
      assert.equal(
        await withLock(lock, async () => "ok", {
          staleMs: 300,
          timeoutMs: 5_000,
        }),
        "ok",
      );
      assert.ok(Date.now() - started < 5_000, "took longer than the timeout");
      assert.equal(existsSync(lock), false);
    });
  });

  it("does not delete a lock that another holder now owns", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      await withLock(lock, async () => {
        writeFileSync(join(lock, "owner"), "someone-else");
      });
      assert.equal(readFileSync(join(lock, "owner"), "utf8"), "someone-else");
    });
  });

  it("breaks a stale lock exactly once when several callers race for it", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      mkdirSync(lock);
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
      let active = 0;
      let max = 0;
      await Promise.all(
        Array.from({ length: 6 }, () =>
          withLock(lock, async () => {
            active++;
            max = Math.max(max, active);
            await new Promise((resolve) => setTimeout(resolve, 10));
            active--;
          }),
        ),
      );
      assert.equal(max, 1);
      assert.equal(existsSync(lock), false);
    });
  });

  it("leaves no .stale-* folders behind after recovering a stale lock", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), "dead-process");
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
      await Promise.all(
        Array.from({ length: 4 }, () => withLock(lock, async () => {})),
      );
      assert.deepEqual(
        readdirSync(dir).filter((name) => name.includes(".stale-")),
        [],
      );
    });
  });

  it("does not delete a folder whose owner differs from the one observed", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), "live-holder");
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
      breakStaleLock(lock, "token-seen-before-the-takeover");
      assert.equal(existsSync(lock), true);
      assert.equal(readFileSync(join(lock, "owner"), "utf8"), "live-holder");
      assert.deepEqual(
        readdirSync(dir).filter((name) => name.includes(".stale-")),
        [],
      );
    });
  });

  it("deletes a stale folder whose owner is still the one observed", async () => {
    await withTempDirAsync(async (dir) => {
      const lock = join(dir, "l");
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), "dead-process");
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
      breakStaleLock(lock, "dead-process");
      assert.equal(existsSync(lock), false);
      assert.deepEqual(
        readdirSync(dir).filter((name) => name.includes(".stale-")),
        [],
      );
    });
  });
});
