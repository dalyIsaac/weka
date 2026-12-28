/**
 * Loaded into the dev container CLI's process before the CLI itself (see
 * runDevcontainer). Gives it a temporary folder for each folder that it runs
 * in, which is a worktree. The CLI names folders in it after the time alone, so
 * two builds that start in the same millisecond would share a Dockerfile.
 *
 * The folder stays after the CLI ends: the CLI looks there for the Compose
 * files of a container that it made before, and for features it has downloaded.
 * `weka rm` and `weka prune` remove it with the worktree.
 *
 * It isn't done with TMPDIR, which initializeCommand and `${localEnv:TMPDIR}`
 * would see too.
 */
import { mkdirSync } from "node:fs";
import os from "node:os";

import { replayPodmanEvents } from "./devcontainer-events.mts";
import { cliTempFolder } from "./paths.mts";

const folder = cliTempFolder(process.cwd());
// Only for this user, because the CLI's Compose files hold variables' values.
mkdirSync(folder, { recursive: true, mode: 0o700 });
os.tmpdir = () => folder;

replayPodmanEvents();
