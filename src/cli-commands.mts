import { posix } from "node:path";

import type { Config } from "./config.mts";

type Clis = NonNullable<Config["cli"]>;

/** Where the commands go. It is on the PATH of nearly every image, before the system's own folders. */
const BIN = "/usr/local/bin";
/** Where weka keeps the scripts that the commands link to, so that it knows which commands are its own. */
const LIB = "/usr/local/lib/weka-cli";

/** `text` as one word of a sh script. */
const quote = (text: string): string =>
  `'${text.replaceAll("'", String.raw`'\''`)}'`;

/** What a command runs. It isn't a link to the file itself, which may not be executable when it is mounted from Windows. */
const wrapper = (file: string): string => `#!/bin/sh
# From "cli" in weka.json. 'weka up' replaces any changes.
exec node ${quote(file)} "$@"`;

/**
 * A sh script that makes each of `clis` a command in a container, for root to
 * run, and removes the ones that an earlier run made and that aren't in `clis`
 * now. `folder` is the workspace folder, which the files are in. Anything it
 * can't do is a line on stdout. It leaves the shell that runs it as it was, so
 * another script can follow. `root` goes before every path that it changes, so
 * that weka's own tests don't change the machine's.
 */
export function installClisScript(
  clis: Clis,
  folder: string,
  root = "",
): string {
  const names = Object.keys(clis);
  const adds = Object.entries(clis).map(
    ([name, path]) =>
      `add ${quote(name)} ${quote(wrapper(posix.join(folder, path)))}`,
  );
  return `(
umask 022
bin=${quote(`${root}${BIN}`)}
lib=${quote(`${root}${LIB}`)}
is_ours() { [ "$(readlink "$bin/$1")" = "$lib/$1" ]; }
for file in "$lib"/*; do
  name=\${file##*/}
  if [ ! -f "$file" ]; then continue; fi
  case ${quote(` ${names.join(" ")} `)} in *" $name "*) continue ;; esac
  if is_ours "$name"; then rm -f "$bin/$name"; fi
  rm -f "$file"
done
add() {
  if { [ -e "$bin/$1" ] || [ -L "$bin/$1" ]; } && ! is_ours "$1"; then
    printf 'left ${BIN}/%s alone, because weka didn'\\''t make it\\n' "$1"
    return
  fi
  { mkdir -p "$bin" "$lib" && printf '%s\\n' "$2" > "$lib/.new" && chmod 755 "$lib/.new" &&
    mv -f "$lib/.new" "$lib/$1" && ln -sf "$lib/$1" "$bin/$1"; } ||
    printf 'couldn'\\''t add the command %s\\n' "$1"
}
${adds.join("\n")}
) 2>/dev/null
`;
}
