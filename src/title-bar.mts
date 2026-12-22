import { ansiRgb, type Colour } from "./colour.mts";
import { BEGIN, END } from "./powershell.mts";

/** A POSIX sh function that prints a title, on a line filled with a background and foreground if given. */
const PRINT_TITLE = String.raw`weka_title() {
  if [ -n "$2" ]; then
    printf '\033[48;2;%sm\033[38;2;%sm %s\033[K\033[0m\n' "$2" "$3" "$1"
  else
    printf '%s\n' "$1"
  fi
}`;

/** For `sh -c`: shows the title in a terminal, given titleArguments. */
export const SHOW_TITLE = `${PRINT_TITLE}
if [ -t 1 ]; then weka_title "$1" "$2" "$3"; fi`;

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

/**
 * What weka puts in ~/.bashrc and ~/.zshrc. It needs TERM_PROGRAM because VS
 * Code also starts an interactive shell to read its environment, and passes
 * that on to every terminal: the guard would be in it.
 */
const RC_BLOCK = `${BEGIN}
# 'weka up' replaces any changes in this block. It shows the worktree's name in VS Code's terminals.
if [ -t 1 ] && [ "\${TERM_PROGRAM:-}" = vscode ] && [ -z "\${WEKA_TITLE_SHOWN:-}" ]; then
  case $- in
    *i*)
      export WEKA_TITLE_SHOWN=1
      if [ -n "\${NO_COLOR:-}" ]; then
        command cat ~/.config/weka/title-plain 2>/dev/null || :
      else
        command cat ~/.config/weka/title 2>/dev/null || :
      fi
      ;;
  esac
fi
${END}`;

/** The same for fish, as a file of its own. */
const FISH_FILE = `# 'weka up' replaces any changes in this file. It shows the worktree's name in VS Code's terminals.
if status is-interactive; and isatty stdout; and test "$TERM_PROGRAM" = vscode; and test -z "$WEKA_TITLE_SHOWN"
    set -gx WEKA_TITLE_SHOWN 1
    if test -n "$NO_COLOR"
        command cat ~/.config/weka/title-plain 2>/dev/null
    else
        command cat ~/.config/weka/title 2>/dev/null
    end
end`;

/**
 * Writes the title's files, and makes the shells' startup files show them.
 * Anything it can't do is a line on stdout, and the rest is still done.
 *
 * The startup files are written in place, because one can be a symlink or a
 * mount. The new content is complete before that, and the old content is put
 * back when writing fails. Commands that a small image can lack, such as cmp
 * and awk, aren't used.
 */
const SET_UP = `LC_ALL=C
export LC_ALL
trap '' HUP INT TERM
begin='${BEGIN}'
end='${END}'
${PRINT_TITLE}
cant_write() { printf "can't write %s, so VS Code's terminals may not show the worktree's name\\n" "$1"; }
if [ -z "\${HOME:-}" ]; then cant_write 'the home folder'; exit 0; fi
dir=$HOME/.config/weka
new=$dir/new.$$
old=$dir/old.$$
trap 'rm -f "$new" "$old"' EXIT
if ! { mkdir -p "$dir" && printf '' > "$new"; } 2>/dev/null; then cant_write '~/.config/weka'; exit 0; fi

same() { [ "$(cat "$1"; echo x)" = "$(cat "$2"; echo x)" ]; }

# Puts $new at $1, a file that is all weka's.
replace() { { [ -f "$1" ] && same "$1" "$new"; } || mv -f "$new" "$1"; }

# Puts the block $3 in the startup file $1, called $2 in messages.
add_block() {
  if [ -e "$1" ]; then
    if [ ! -f "$1" ] || ! cat "$1" > "$old"; then cant_write "$2"; return; fi
  else
    printf '' > "$old"
  fi
  case "$(grep -cxF "$begin" "$old") $(grep -cxF "$end" "$old") $(sed -n "/^$begin\\$/,\\$p" "$old" | grep -cxF "$end")" in
    '0 0 0') { printf '%s\\n' "$3" && cat "$old"; } > "$new" ;;
    '1 1 1') { sed "/^$begin\\$/,\\$d" "$old" && printf '%s\\n' "$3" && sed "1,/^$end\\$/d" "$old"; } > "$new" ;;
    *)
      printf "left %s alone, because its '%s' and '%s' lines don't pair up\\n" "$2" "$begin" "$end"
      return
      ;;
  esac || { cant_write "$2"; return; }
  if same "$old" "$new" || cat "$new" > "$1"; then return; fi
  cat "$old" > "$1"
  cant_write "$2"
}

{ weka_title "$1" "$2" "$3" > "$new" && replace "$dir/title"; } 2>/dev/null || cant_write '~/.config/weka/title'
{ weka_title "$1" '' '' > "$new" && replace "$dir/title-plain"; } 2>/dev/null || cant_write '~/.config/weka/title-plain'
if command -v bash >/dev/null; then add_block ~/.bashrc '~/.bashrc' "$4" 2>/dev/null; fi
if command -v zsh >/dev/null; then add_block ~/.zshrc '~/.zshrc' "$4" 2>/dev/null; fi
if command -v fish >/dev/null; then
  { mkdir -p ~/.config/fish/conf.d && printf '%s\\n' "$5" > "$new" && replace ~/.config/fish/conf.d/weka.fish; } 2>/dev/null ||
    cant_write '~/.config/fish/conf.d/weka.fish'
fi
exit 0`;

/** The command that makes VS Code's terminals in a container show the title. It needs only a POSIX sh. */
export function setUpTerminalsCommand(title: string, colour: Colour): string[] {
  return [
    "sh",
    "-c",
    SET_UP,
    "sh",
    ...titleArguments(title, colour),
    RC_BLOCK,
    FISH_FILE,
  ];
}
