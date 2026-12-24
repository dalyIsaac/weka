/** Runs scripts in a running container, and keeps folders of its home folder outside it. */
import { exec } from "./exec.mts";

export interface InContainer {
  /** The container's id. */
  id: string;
  /** The user that the dev container's commands run as. */
  user: string;
  cwd: string;
}

/**
 * Runs a sh script in the container, and returns its output. The script is on
 * stdin: on Windows, a `docker` that is a .cmd file can't take line breaks.
 */
export function runScript(
  { id, cwd }: InContainer,
  user: string,
  script: string,
  args: readonly string[] = [],
): string {
  const result = exec(
    "docker",
    ["exec", "-i", "-u", user, id, "sh", "-s", "--", ...args],
    { cwd, input: script },
  );
  if (!result.ok) {
    throw new Error(result.stderr || `exit code ${result.status}`);
  }
  return result.stdout;
}

/**
 * Links each folder to its place in the store. As with a volume, what the image
 * has there is only used while the store's folder is empty. `mv` fails for a
 * folder that is a mount, so its content is left alone.
 */
const LINK = `set -e
store=$1
shift
for path; do
  kept=$store/$path
  link=$HOME/$path
  mkdir -p "$kept" "$(dirname "$link")"
  if [ "$(readlink "$link" 2>/dev/null)" = "$kept" ]; then continue; fi
  if [ -L "$link" ]; then
    rm "$link"
  elif [ -d "$link" ]; then
    mv "$link" "$link.weka-old"
    if [ -z "$(ls -A "$kept")" ]; then cp -Rp "$link.weka-old/." "$kept/"; fi
    rm -rf "$link.weka-old"
  elif [ -e "$link" ]; then
    echo "$link isn't a folder" >&2
    exit 1
  fi
  ln -s "$kept" "$link"
done`;

/** Keeps `paths`, folders in the user's home folder, in `store`, which mirrors that folder. */
export function linkFolders(
  container: InContainer,
  store: string,
  paths: readonly string[],
): void {
  runScript(container, container.user, LINK, [store, ...paths]);
}
