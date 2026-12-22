import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  allocatePorts,
  readRegistry,
  registryPath,
  releaseEntries,
  reservePorts,
  writeRegistry,
  type PortEntry,
  type PortRange,
  type WorktreeKey,
} from "../src/ports.mts";
import { withTempDir, withTempDirAsync } from "./support/temp.mts";
import { portName } from "./support/generators.mts";

/** Small on purpose, so that collisions and wrap-around are likely. */
const RANGE: PortRange = { min: 20000, max: 20059 };

function drawRequest(tc: hegel.TestCase): {
  key: WorktreeKey;
  names: string[];
} {
  const key = {
    repo: tc.draw(gs.sampledFrom(["/r/one", "/r/two"])),
    worktree: tc.draw(gs.sampledFrom(["a", "b", "c", "d", "e", "f"])),
  };
  const names = tc.draw(
    gs.arrays(portName(), { maxSize: 3, uniqueBy: (name: string) => name }),
  );
  return { key, names };
}

function drawBusy(tc: hegel.TestCase): Set<number> {
  return new Set(
    tc.draw(
      gs.arrays(gs.integers({ minValue: RANGE.min, maxValue: RANGE.max }), {
        maxSize: 10,
      }),
    ),
  );
}

function assertValid(entries: readonly PortEntry[]): void {
  const ports = entries.map((entry) => entry.hostPort);
  assert.equal(
    new Set(ports).size,
    ports.length,
    "a host port was handed out twice",
  );
  for (const port of ports) {
    assert.ok(
      port >= RANGE.min && port <= RANGE.max,
      `${port} is out of range`,
    );
  }
  const ids = entries.map((e) => `${e.repo}|${e.worktree}|${e.name}`);
  assert.equal(new Set(ids).size, ids.length, "an entry is duplicated");
}

describe("registry round trip properties", () => {
  it("a registry built by repeated allocate and release reads back unchanged after writeRegistry", () => {
    hegel.test(
      (tc) => {
        let entries: PortEntry[] = [];
        const steps = tc.draw(gs.integers({ minValue: 1, maxValue: 10 }));
        for (let i = 0; i < steps; i++) {
          const { key, names } = drawRequest(tc);
          if (tc.draw(gs.booleans())) {
            entries = releaseEntries(entries, key);
          } else {
            entries = allocatePorts(
              entries,
              key,
              names,
              drawBusy(tc),
              RANGE,
            ).entries;
          }
        }
        withTempDir((dir) => {
          const path = join(dir, "ports.json");
          writeRegistry(path, entries);
          assert.deepEqual(readRegistry(path), entries);
        });
      },
      { testCases: 100 },
    );
  });
});

describe("allocatePorts properties", () => {
  it("never hands out a port twice, outside the range, or one that is busy", () => {
    hegel.test(
      (tc) => {
        let entries: PortEntry[] = [];
        const count = tc.draw(gs.integers({ minValue: 1, maxValue: 12 }));
        for (let i = 0; i < count; i++) {
          const { key, names } = drawRequest(tc);
          const busy = drawBusy(tc);
          const before = entries;
          const result = allocatePorts(entries, key, names, busy, RANGE);
          entries = result.entries;
          assertValid(entries);
          assert.deepEqual(
            Object.keys(result.ports).toSorted(),
            names.toSorted(),
          );
          // A port the worktree already held may be busy (its own container); a new one never is.
          const held = new Set(
            before
              .filter((e) => e.repo === key.repo && e.worktree === key.worktree)
              .map((e) => e.hostPort),
          );
          for (const port of Object.values(result.ports)) {
            if (!held.has(port)) assert.ok(!busy.has(port), `${port} is busy`);
          }
        }
      },
      { testCases: 300 },
    );
  });

  it("is stable: asking again changes nothing, whatever else is busy", () => {
    hegel.test(
      (tc) => {
        let entries: PortEntry[] = [];
        const count = tc.draw(gs.integers({ minValue: 1, maxValue: 8 }));
        for (let i = 0; i < count; i++) {
          const { key, names } = drawRequest(tc);
          entries = allocatePorts(
            entries,
            key,
            names,
            new Set(),
            RANGE,
          ).entries;
        }
        const { key, names } = drawRequest(tc);
        const first = allocatePorts(entries, key, names, new Set(), RANGE);
        const again = allocatePorts(
          first.entries,
          key,
          names,
          drawBusy(tc),
          RANGE,
        );
        assert.deepEqual(again.ports, first.ports);
        assert.deepEqual(again.entries, first.entries);
      },
      { testCases: 200 },
    );
  });

  it("leaves other worktrees' entries alone", () => {
    hegel.test(
      (tc) => {
        let entries: PortEntry[] = [];
        for (let i = 0; i < 6; i++) {
          const { key, names } = drawRequest(tc);
          entries = allocatePorts(
            entries,
            key,
            names,
            new Set(),
            RANGE,
          ).entries;
        }
        const { key, names } = drawRequest(tc);
        const others = (list: readonly PortEntry[]) =>
          list.filter(
            (e) => e.repo !== key.repo || e.worktree !== key.worktree,
          );
        const result = allocatePorts(entries, key, names, drawBusy(tc), RANGE);
        assert.deepEqual(others(result.entries), others(entries));
      },
      { testCases: 200 },
    );
  });

  it("releasing a worktree removes exactly its entries, and reserving again never duplicates", () => {
    hegel.test(
      (tc) => {
        let entries: PortEntry[] = [];
        for (let i = 0; i < 6; i++) {
          const { key, names } = drawRequest(tc);
          entries = allocatePorts(
            entries,
            key,
            names,
            new Set(),
            RANGE,
          ).entries;
        }
        const { key, names } = drawRequest(tc);
        const released = releaseEntries(entries, key);
        assert.ok(
          released.every(
            (e) => e.repo !== key.repo || e.worktree !== key.worktree,
          ),
        );
        assert.equal(
          released.length,
          entries.filter(
            (e) => e.repo !== key.repo || e.worktree !== key.worktree,
          ).length,
        );
        assertValid(
          allocatePorts(released, key, names, drawBusy(tc), RANGE).entries,
        );
      },
      { testCases: 200 },
    );
  });

  it("drops names the worktree no longer asks for", () => {
    hegel.test(
      (tc) => {
        const { key, names } = drawRequest(tc);
        const first = allocatePorts([], key, names, new Set(), RANGE);
        const kept = names.slice(0, Math.floor(names.length / 2));
        const second = allocatePorts(
          first.entries,
          key,
          kept,
          new Set(),
          RANGE,
        );
        assert.deepEqual(
          second.entries.map((e) => e.name).toSorted(),
          kept.toSorted(),
        );
        for (const name of kept)
          assert.equal(second.ports[name], first.ports[name]);
      },
      { testCases: 100 },
    );
  });

  it("fails clearly when the range is full", () => {
    const tiny: PortRange = { min: 20000, max: 20001 };
    assert.throws(
      () =>
        allocatePorts(
          [],
          { repo: "/r", worktree: "a" },
          ["x", "y", "z"],
          new Set(),
          tiny,
        ),
      /no free host port/,
    );
  });
});

function isMine(entry: PortEntry, key: WorktreeKey): boolean {
  return entry.repo === key.repo && entry.worktree === key.worktree;
}

/** A registry of a few worktrees, a request from one of them, and some ports that something listens on. */
function drawReservation(tc: hegel.TestCase) {
  let entries: PortEntry[] = [];
  const count = tc.draw(gs.integers({ minValue: 0, maxValue: 6 }));
  for (let i = 0; i < count; i++) {
    const { key, names } = drawRequest(tc);
    entries = allocatePorts(entries, key, names, new Set(), RANGE).entries;
  }
  const { key, names } = drawRequest(tc);
  // Mostly ask again for what is held, which is where rechecking matters.
  const held = entries.filter((entry) => isMine(entry, key));
  const wanted = [
    ...new Set([
      ...held.filter(() => tc.draw(gs.booleans())).map((entry) => entry.name),
      ...names,
    ]),
  ];
  const taken = drawBusy(tc);
  for (const entry of entries) {
    if (tc.draw(gs.booleans())) taken.add(entry.hostPort);
  }
  return {
    entries,
    key,
    held: new Map(held.map((entry) => [entry.name, entry.hostPort])),
    request: Object.fromEntries(wanted.map((name) => [name, 3000])),
    taken,
  };
}

describe("reservePorts with recheckHeld", () => {
  it("moves exactly the held ports that are taken, and saves the result", async () => {
    await hegel.testAsync(
      async (tc) => {
        const { entries, key, held, request, taken } = drawReservation(tc);
        const recheckHeld = tc.draw(gs.booleans());
        await withTempDirAsync(async (dir) => {
          const path = registryPath(dir);
          writeRegistry(path, entries);
          const options = {
            dir,
            range: RANGE,
            recheckHeld,
            isFree: async (port: number) => !taken.has(port),
          };
          const ports = await reservePorts(key, request, options);

          assert.deepEqual(
            Object.keys(ports).toSorted(),
            Object.keys(request).toSorted(),
          );
          for (const [name, port] of Object.entries(ports)) {
            const before = held.get(name);
            if (before !== undefined && !(recheckHeld && taken.has(before))) {
              assert.equal(port, before, `${name} moved`);
            } else {
              assert.notEqual(port, before, `${name} didn't move`);
              assert.ok(!taken.has(port), `${port} is taken`);
            }
          }
          const saved = readRegistry(path);
          assertValid(saved);
          assert.deepEqual(
            Object.fromEntries(
              saved
                .filter((entry) => isMine(entry, key))
                .map((entry) => [entry.name, entry.hostPort]),
            ),
            ports,
          );
          assert.deepEqual(
            saved.filter((entry) => !isMine(entry, key)),
            entries.filter((entry) => !isMine(entry, key)),
          );

          const text = readFileSync(path, "utf8");
          assert.deepEqual(await reservePorts(key, request, options), ports);
          assert.equal(readFileSync(path, "utf8"), text);
        });
      },
      { testCases: 100 },
    );
  });

  it("throws and leaves the registry unchanged when no port is free for a taken held one", async () => {
    await hegel.testAsync(
      async (tc) => {
        const size = tc.draw(gs.integers({ minValue: 1, maxValue: 5 }));
        const range = { min: 20000, max: 20000 + size - 1 };
        const names = Array.from({ length: size }, (_, i) => `p${i}`);
        const key = { repo: "/r", worktree: "a" };
        const { entries } = allocatePorts([], key, names, new Set(), range);
        await withTempDirAsync(async (dir) => {
          const path = registryPath(dir);
          writeRegistry(path, entries);
          const text = readFileSync(path, "utf8");
          // Every port in the range is held, so a taken one has nowhere to go, not even back.
          const gone = tc.draw(gs.sampledFrom(entries)).hostPort;
          await assert.rejects(
            reservePorts(
              key,
              Object.fromEntries(names.map((name) => [name, 3000])),
              {
                dir,
                range,
                recheckHeld: true,
                isFree: async (port) => port !== gone,
              },
            ),
            /no free host port/,
          );
          assert.equal(readFileSync(path, "utf8"), text);
        });
      },
      { testCases: 25 },
    );
  });
});
