import { ansiRgb, type Colour } from "./colour.mts";
import { BEGIN, END } from "./profile.mts";
import {
  FISH_LABEL,
  fishVariables,
  POSIX_LABEL,
  posixVariables,
} from "./prompt-label.mts";

/** A POSIX sh function that prints a title, on a line filled with a background and foreground if given. */
const PRINT_TITLE = String.raw`weka_title() {
  if [ -n "$2" ]; then
    printf '\033[48;2;%sm\033[38;2;%sm %s\033[K\033[0m\n' "$2" "$3" "$1"
  else
    printf '%s\n' "$1"
  fi
}`;

/**
 * For `sh -c`: shows the title in a terminal, given titleArguments, and asks
 * the shell that it starts to show the name before each prompt (see rcBlock).
 * The line it prints is all there is in a shell that weka didn't set up.
 */
export const SHOW_TITLE = `${PRINT_TITLE}
if [ -t 1 ]; then
  weka_title "$1" "$2" "$3"
  if [ -n "$2" ]; then WEKA_SHELL=colour; else WEKA_SHELL=plain; fi
  export WEKA_SHELL
fi`;

/**
 * The title and its colours as the arguments $1 to $3 of a script. They are
 * never part of a script's text, because a branch name can have quotes and
 * `$(...)` in it. Control characters, which only a folder name can have, could
 * change the terminal.
 */
export function titleArguments(
  title: string,
  colour: Colour | undefined,
): [title: string, background: string, foreground: string] {
  return [
    title.replaceAll(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "?"),
    colour === undefined ? "" : ansiRgb(colour.background),
    colour === undefined ? "" : ansiRgb(colour.foreground),
  ];
}

/** Where the set-up puts the worktree's name and colour. */
const TITLE_DIR = "/etc/weka";

/**
 * What weka puts in bash's and zsh's startup files. The name goes before the
 * prompts of VS Code's terminals and `weka shell` only. VS Code also starts an
 * interactive shell to read its environment, which isn't in a terminal.
 */
const rcBlock = (dir: string, history: string): string => `${BEGIN}
# 'weka up' replaces any changes in this block. It puts the worktree's name before each prompt, and sets
# WEKA_NAME, WEKA_COLOR and WEKA_TEXT_COLOR for prompt themes. WEKA_PROMPT=0 leaves the prompt alone.
# It also keeps the shell's history in a folder that the repository's worktrees share.
${posixVariables(dir)}
if [ -t 1 ] && [ "\${TERM:-}" != dumb ] && { [ "\${TERM_PROGRAM:-}" = vscode ] || [ -n "\${WEKA_SHELL:-}" ]; }; then
  case $- in
    *i*)
      ${POSIX_LABEL}
      ;;
  esac
fi
${history}
${END}`;

/** The same for fish, as a file of its own. */
const fishFile = (dir: string): string =>
  `# 'weka up' replaces any changes in this file. It puts the worktree's name before each prompt, and sets
# WEKA_NAME, WEKA_COLOR and WEKA_TEXT_COLOR for prompt themes. WEKA_PROMPT=0 leaves the prompt alone.
if status is-interactive
${fishVariables(dir)}
end
if status is-interactive; and isatty stdout; and test "$TERM" != dumb; and begin
        test "$TERM_PROGRAM" = vscode; or test -n "$WEKA_SHELL"
    end
${FISH_LABEL}
end`;

/** `text` as one word of a sh script. */
export const quote = (text: string): string =>
  `'${text.replaceAll("'", String.raw`'\''`)}'`;

/**
 * Writes the name's files, and makes the shells' system-wide startup files
 * show it. The user's own are left alone: dotfiles often replace them after
 * `weka up`. Anything it can't do is a line on stdout, and the rest is still
 * done.
 *
 * The startup files are written in place, because one can be a symlink or a
 * mount. The new content is complete before that, and the old content is put
 * back when writing fails. Commands that a small image can lack, such as cmp
 * and awk, aren't used.
 */
const setUpScript = (root: string, history: string): string => `LC_ALL=C
export LC_ALL
umask 022
trap '' HUP INT TERM
begin='${BEGIN}'
end='${END}'
root=${quote(root)}
rc=${quote(rcBlock(`${root}${TITLE_DIR}`, history))}
fish=${quote(fishFile(`${root}${TITLE_DIR}`))}
dir=$root${TITLE_DIR}
new=$dir/new.$$
old=$dir/old.$$
cant_write() { printf "can't write %s, so prompts may not show the worktree's name, or terminals keep their history\\n" "$1"; }
trap 'rm -f "$new" "$old"' EXIT
if ! { mkdir -p "$dir" && printf '' > "$new"; } 2>/dev/null; then cant_write ${TITLE_DIR}; exit 0; fi

same() { [ "$(cat "$1"; echo x)" = "$(cat "$2"; echo x)" ]; }

# Puts $new at $1, a file that is all weka's.
replace() { { [ -f "$root$1" ] && same "$root$1" "$new"; } || mv -f "$new" "$root$1"; }

# Puts the block in the startup file $1.
add_block() {
  file=$root$1
  if [ -e "$file" ]; then
    if [ ! -f "$file" ] || ! cat "$file" > "$old"; then cant_write "$1"; return; fi
  else
    printf '' > "$old"
  fi
  case "$(grep -cxF "$begin" "$old") $(grep -cxF "$end" "$old") $(sed -n "/^$begin\\$/,\\$p" "$old" | grep -cxF "$end")" in
    '0 0 0') { printf '%s\\n' "$rc" && cat "$old"; } > "$new" ;;
    '1 1 1') { sed "/^$begin\\$/,\\$d" "$old" && printf '%s\\n' "$rc" && sed "1,/^$end\\$/d" "$old"; } > "$new" ;;
    *)
      printf "left %s alone, because its '%s' and '%s' lines don't pair up\\n" "$1" "$begin" "$end"
      return
      ;;
  esac || { cant_write "$1"; return; }
  if same "$old" "$new" || cat "$new" > "$file"; then return; fi
  cat "$old" > "$file"
  cant_write "$1"
}

# The file depends on how bash was built, so weka doesn't create one that may never be read.
# Debian, Ubuntu, Arch and openSUSE have the first, and Alpine the second. In Fedora and RHEL, the default
# ~/.bashrc reads the third.
add_to_bash() {
  for path in /etc/bash.bashrc /etc/bash/bashrc /etc/bashrc; do
    if [ -e "$root$path" ]; then add_block "$path"; return; fi
  done
  echo "bash has no system-wide startup file, so bash's prompts won't show the worktree's name, and bash's history is lost with the container"
}

for part in "name $1" "colour $2" "text-colour $3"; do
  file=${TITLE_DIR}/\${part%% *}
  { printf '%s\\n' "\${part#* }" > "$new" && replace "$file"; } 2>/dev/null || cant_write "$file"
done
if command -v bash >/dev/null; then add_to_bash 2>/dev/null; fi
if command -v zsh >/dev/null; then
  if [ -d "$root/etc/zsh" ]; then add_block /etc/zsh/zshrc; else add_block /etc/zshrc; fi 2>/dev/null
fi
if command -v fish >/dev/null; then
  { mkdir -p "$root/etc/fish/conf.d" && printf '%s\\n' "$fish" > "$new" && replace /etc/fish/conf.d/weka.fish; } 2>/dev/null ||
    cant_write /etc/fish/conf.d/weka.fish
fi
exit 0
`;

/**
 * The command that makes a container's terminals show the name, and adds
 * `history` (see historyBlock) to bash's and zsh's startup files. It needs root
 * and a POSIX sh, which reads the script from stdin: on Windows, a `docker`
 * that is a .cmd file can't take arguments with line breaks. `root` goes before
 * every path, so that weka's own tests don't change the machine's /etc.
 */
export function setUpTerminalsCommand(
  title: string,
  colour: Colour,
  {
    history = ":",
    root = "",
  }: { history?: string | undefined; root?: string } = {},
): { command: string[]; input: string } {
  return {
    command: [
      "sh",
      "-s",
      "--",
      titleArguments(title, colour)[0],
      colour.background,
      colour.foreground,
    ],
    input: setUpScript(root, history),
  };
}
