import { ansiRgb, type Colour } from "./colour.mts";
import { BEGIN, END } from "./profile.mts";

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
 * the shell that it starts to keep the title in the top row (see rcBlock). The
 * line it prints is all there is in a shell that weka didn't set up.
 */
export const SHOW_TITLE = `${PRINT_TITLE}
if [ -t 1 ]; then
  weka_title "$1" "$2" "$3"
  if [ -n "$2" ]; then WEKA_BAR=colour; else WEKA_BAR=plain; fi
  export WEKA_BAR
fi`;

/** For the host's terminal, after a shell that kept the title in the top row: scrolls the whole screen again. */
export const RELEASE_TITLE = "\u001B7\u001B[r\u001B8";

/**
 * printf's format for drawing the title in the top row, given the terminal's
 * height and the title. It makes the rows below the only ones that scroll,
 * which also moves the cursor, so the cursor is saved around that. A cursor in
 * the top row, as after `clear`, moves to the second: up and down again does
 * that, and never scrolls. From the second row it goes to the third, and
 * elsewhere it stays. A long title mustn't wrap.
 */
const DRAW = String.raw`\0337\033[2;%dr\0338\033[A\033[B\0337\033[H\033[2K\033[?7l%s\033[?7h\0338`;

/**
 * printf's format for what `less` sends when it starts, as LESS_TERMCAP_ks: the
 * usual switch to the keypad's own keys, after letting the whole screen scroll.
 * `less` scrolls back from the top row, which does nothing with that row kept,
 * and so loses lines, also in `git log`. The next prompt keeps the row again.
 */
const PAGER_KEYS = String.raw`\0337\033[r\0338\033[?1h\033=`;

/**
 * printf's format for taking the title off the screen as a shell exits: the
 * whole screen scrolls again, and the top row is cleared. A shell outside this
 * one draws it again at its next prompt.
 */
const ERASE = String.raw`\0337\033[r\033[H\033[2K\0338`;

/** printf's format for clearing the screen, for Ctrl+L. */
const CLEAR = String.raw`\033[H\033[2J`;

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

/** Where the set-up puts the title: coloured in `title`, without colour in `title-plain`. */
const TITLE_DIR = "/etc/weka";

/**
 * What weka puts in bash's and zsh's startup files. It keeps the title in the
 * terminal's top row, and draws it again at each prompt and on Ctrl+L, because
 * `clear` and full-screen programs such as vi can remove it. Only for VS Code's
 * terminals and `weka shell`. VS Code also starts an interactive shell to read
 * its environment, which isn't in a terminal.
 *
 * The first drawing that knows the terminal's height scrolls what is on the
 * screen out of the way, because `docker exec` can set the size after the shell
 * has started. Later shells, which have WEKA_TITLE_SHOWN, leave the screen. Scrolled-off lines don't reach the
 * terminal's scrollback while the top row is kept.
 */
const rcBlock = (dir: string, history: string): string => `${BEGIN}
# 'weka up' replaces any changes in this block. It keeps the worktree's name at the top of the terminal,
# and keeps the shell's history in a folder that the repository's worktrees share.
if [ -t 1 ] && [ "\${TERM:-}" != dumb ] && { [ "\${TERM_PROGRAM:-}" = vscode ] || [ -n "\${WEKA_BAR:-}" ]; }; then
  case $- in
    *i*)
      if [ "\${WEKA_BAR:-}" = plain ] || [ -n "\${NO_COLOR:-}" ]; then
        weka_line=$(command cat ${dir}/title-plain 2>/dev/null) || :
      else
        weka_line=$(command cat ${dir}/title 2>/dev/null) || :
      fi
      weka_rows() {
        weka_height=\${LINES:-0}
        if [ "$weka_height" -lt 1 ]; then weka_height=$(command stty size 2>/dev/null) || :; fi
        weka_height=\${weka_height%% *}
        [ "\${weka_height:-0}" -ge 3 ]
      }
      weka_bar() {
        local weka_status=$?
        if weka_rows; then
          if [ -z "\${WEKA_TITLE_SHOWN:-}" ]; then
            export WEKA_TITLE_SHOWN=1
            printf '\\033[%d;1H' "$weka_height"
            weka_row=0
            while [ "$weka_row" -lt "$weka_height" ]; do echo; weka_row=$((weka_row + 1)); done
            printf '\\033[H'
          fi
          printf '${DRAW}' "$weka_height" "$weka_line"
          weka_drawn=1
        fi
        # With set -e, a prompt hook that fails closes the shell.
        case $- in *e*) return 0 ;; esac
        return $weka_status
      }
      weka_bar_off() {
        if [ -n "\${weka_drawn:-}" ]; then printf '${ERASE}'; fi
      }
      if [ -n "$weka_line" ]; then
        weka_bar
        if [ -z "\${LESS_TERMCAP_ks:-}" ]; then
          LESS_TERMCAP_ks=$(printf '${PAGER_KEYS}')
          export LESS_TERMCAP_ks
        fi
        if [ -n "\${BASH_VERSION:-}" ]; then
          PROMPT_COMMAND="weka_bar\${PROMPT_COMMAND:+
$PROMPT_COMMAND}"
          if [ -z "$(trap -p EXIT)" ]; then trap weka_bar_off EXIT; fi
          weka_clear() { printf '${CLEAR}'; weka_bar; }
          bind -x '"\\C-l": weka_clear' 2>/dev/null || :
          bind -m vi-command -x '"\\C-l": weka_clear' 2>/dev/null || :
        elif [ -n "\${ZSH_VERSION:-}" ]; then
          precmd_functions+=(weka_bar)
          zshexit_functions+=(weka_bar_off)
          weka_clear() { printf '${CLEAR}'; weka_bar; zle reset-prompt; }
          zle -N clear-screen weka_clear
        fi
      fi
      ;;
  esac
fi
${history}
${END}`;

/** The same for fish, as a file of its own. */
const fishFile = (dir: string): string =>
  `# 'weka up' replaces any changes in this file. It keeps the worktree's name at the top of the terminal.
if status is-interactive; and isatty stdout; and test "$TERM" != dumb; and begin
        test "$TERM_PROGRAM" = vscode; or test -n "$WEKA_BAR"
    end
    if test "$WEKA_BAR" = plain; or test -n "$NO_COLOR"
        set -g weka_line (command cat ${dir}/title-plain 2>/dev/null)
    else
        set -g weka_line (command cat ${dir}/title 2>/dev/null)
    end
    function weka_rows
        set -g weka_height $LINES
        if not test "$weka_height" -ge 1 2>/dev/null
            set weka_height (command stty size 2>/dev/null | string split -f1 ' ')
        end
        test "$weka_height" -ge 3 2>/dev/null
    end
    if test -n "$weka_line"
        function weka_bar --on-event fish_prompt
            if weka_rows
                if test -z "$WEKA_TITLE_SHOWN"
                    set -gx WEKA_TITLE_SHOWN 1
                    printf '\\033[%d;1H' $weka_height
                    for weka_row in (seq $weka_height)
                        echo
                    end
                    printf '\\033[H'
                end
                printf '${DRAW}' $weka_height "$weka_line"
                set -g weka_drawn 1
            end
        end
        function weka_bar_off --on-event fish_exit
            if set -q weka_drawn
                printf '${ERASE}'
            end
        end
        weka_bar
        if not set -q LESS_TERMCAP_ks
            set -gx LESS_TERMCAP_ks (printf '${PAGER_KEYS}' | string collect)
        end
        for weka_mode in default insert
            bind -M $weka_mode \\cl 'printf "${CLEAR}"; weka_bar; commandline -f repaint'
        end
    end
end`;

/** `text` as one word of a sh script. */
export const quote = (text: string): string =>
  `'${text.replaceAll("'", String.raw`'\''`)}'`;

/**
 * Writes the title's files, and makes the shells' system-wide startup files
 * keep the title on screen. The user's own are left alone: dotfiles often replace them after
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
${PRINT_TITLE}
cant_write() { printf "can't write %s, so terminals may not show the worktree's name or keep their history\\n" "$1"; }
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
  echo "bash has no system-wide startup file, so VS Code's bash terminals won't show the worktree's name, and bash's history is lost with the container"
}

{ weka_title "$1" "$2" "$3" > "$new" && replace ${TITLE_DIR}/title; } 2>/dev/null || cant_write ${TITLE_DIR}/title
{ weka_title "$1" '' '' > "$new" && replace ${TITLE_DIR}/title-plain; } 2>/dev/null || cant_write ${TITLE_DIR}/title-plain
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
 * The command that makes VS Code's terminals in a container show the title, and
 * adds `history` (see historyBlock) to bash's and zsh's startup files. It
 * needs root and a POSIX sh, which reads the script from stdin: on Windows, a
 * `docker` that is a .cmd file can't take arguments with line breaks. `root`
 * goes before every path, so that weka's own tests don't change the machine's
 * /etc.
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
    command: ["sh", "-s", "--", ...titleArguments(title, colour)],
    input: setUpScript(root, history),
  };
}
