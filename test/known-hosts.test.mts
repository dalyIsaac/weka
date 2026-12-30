import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";

import { windowsKnownHostsIsEmpty } from "../src/known-hosts.mts";
import { makeTempDir, removeDir, writeText } from "./e2e/helpers.mts";

import type { Exec } from "../src/exec.mts";

it("tells an empty known_hosts from a missing one and one with a key", (t) => {
  const home = makeTempDir();
  t.after(() => removeDir(home));
  const windows: Exec = () => ({
    ok: true,
    status: 0,
    stdout: home,
    stderr: "",
  });
  assert.equal(windowsKnownHostsIsEmpty(windows), false);
  writeText(join(home, ".ssh", "known_hosts"), "");
  assert.equal(windowsKnownHostsIsEmpty(windows), true);
  writeText(join(home, ".ssh", "known_hosts"), "example.com ssh-ed25519 a\n");
  assert.equal(windowsKnownHostsIsEmpty(windows), false);
});
