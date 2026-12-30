/**
 * The worktree's name before each prompt, and the variables that a prompt theme
 * can show it with. These are parts of the startup files that title-bar.mts
 * writes. `dir` has the files that its set-up writes.
 */

/** The variables, each with the file in `dir` that has its value. */
export const LABEL_VARIABLES = [
  ["WEKA_NAME", "name"],
  ["WEKA_COLOR", "colour"],
  ["WEKA_TEXT_COLOR", "text-colour"],
] as const;

/** For any interactive bash or zsh. */
export const posixVariables = (dir: string): string => `case $- in
  *i*)
    if [ -r ${dir}/name ]; then
${LABEL_VARIABLES.map(([name, file]) => `      ${name}=$(command cat ${dir}/${file} 2>/dev/null) || :`).join("\n")}
      export ${LABEL_VARIABLES.map(([name]) => name).join(" ")}
    fi
    ;;
esac`;

/**
 * For bash and zsh. A theme can build the prompt
 * anew each time, so weka_label also runs after the hooks that the dotfiles
 * add. The name is never part of the prompt's text, because the shells would
 * run a `$(...)` in a branch name: bash reads the variable as it draws the
 * prompt, and zsh takes it from psvar.
 */
export const POSIX_LABEL = String.raw`if [ -n "${"$"}{WEKA_NAME:-}" ]; then
        weka_colour=
        if [ "${"$"}{WEKA_SHELL:-}" != plain ] && [ -z "${"$"}{NO_COLOR:-}" ]; then weka_colour=${"$"}{WEKA_COLOR:-}; fi
        if [ -n "${"$"}{BASH_VERSION:-}" ]; then
          weka_prefix='[${"$"}{WEKA_NAME}] '
          if [ -n "$weka_colour" ]; then
            printf -v weka_prefix '\\[\\e[48;2;%d;%d;%d;38;2;%d;%d;%dm\\] ${"$"}{WEKA_NAME} \\[\\e[0m\\] ' \
              "0x${"$"}{weka_colour:1:2}" "0x${"$"}{weka_colour:3:2}" "0x${"$"}{weka_colour:5:2}" \
              "0x${"$"}{WEKA_TEXT_COLOR:1:2}" "0x${"$"}{WEKA_TEXT_COLOR:3:2}" "0x${"$"}{WEKA_TEXT_COLOR:5:2}"
          fi
          # For the first prompt, weka_label runs before the dotfiles' hooks, and then it moves behind
          # them, so that it sees the prompt they build and leaves them PIPESTATUS. VS Code's shell
          # integration and bash-preexec take anything outside their wrappers for a typed command.
          weka_move_label() {
            local all array= entry
            case $(declare -p PROMPT_COMMAND 2>/dev/null) in 'declare -a'*) array=1 ;; esac
            all=${"$"}{PROMPT_COMMAND-}
            case $all in
              *__vsc_prompt_cmd*)
                all=${"$"}{__vsc_original_prompt_command-}
                # VS Code wraps only the first entry of an array, so the others join it.
                if [ -n "$array" ]; then
                  for entry in "${"$"}{!PROMPT_COMMAND[@]}"; do
                    if [ "$entry" != 0 ]; then
                      all=${"$"}{all:+$all$'\n'}${"$"}{PROMPT_COMMAND[entry]}
                      unset "PROMPT_COMMAND[$entry]"
                    fi
                  done
                  array=
                fi
                ;;
            esac
            # Only at the start: a dotfile can join its own hook to weka's with a ";".
            case $all in
              weka_label) all= ;;
              weka_label$'\n'* | 'weka_label;'*) all=${"$"}{all#weka_label?} ;;
            esac
            case $all in
              *__bp_interactive_mode*) all=${"$"}{all/__bp_interactive_mode/weka_label$'\n'__bp_interactive_mode} ;;
              *)
                # An array's later entries run after its first, so it goes at the end of the array.
                if [ -n "$array" ] && [ "${"$"}{#PROMPT_COMMAND[@]}" -gt 1 ]; then
                  PROMPT_COMMAND=$all
                  PROMPT_COMMAND+=(weka_label)
                  return
                fi
                all=${"$"}{all:+$all$'\n'}weka_label
                ;;
            esac
            case ${"$"}{PROMPT_COMMAND-} in
              *__vsc_prompt_cmd*) __vsc_original_prompt_command=$all ;;
              *) PROMPT_COMMAND=$all ;;
            esac
          }
          weka_label() {
            local weka_status=$?
            if [ -z "${"$"}{weka_label_moved:-}" ]; then
              weka_label_moved=1
              weka_move_label
            fi
            if [ "${"$"}{WEKA_PROMPT:-}" != 0 ] && shopt -q promptvars; then
              case ${"$"}{PS1-} in
                *'${"$"}{WEKA_NAME}'*) ;;
                *)
                  # VS Code wraps a prompt that it hasn't wrapped itself, so it is told of the label.
                  if [ "${"$"}{PS1-}" = "${"$"}{__vsc_custom_PS1-}" ]; then __vsc_custom_PS1="$weka_prefix${"$"}{PS1-}"; fi
                  PS1="$weka_prefix${"$"}{PS1-}"
                  ;;
              esac
            fi
            case $- in *e*) return 0 ;; esac
            return $weka_status
          }
          # Not again when the dotfiles read this file a second time.
          case ${"$"}{PROMPT_COMMAND-} in
            *weka_label*) ;;
            *) PROMPT_COMMAND="weka_label${"$"}{PROMPT_COMMAND:+
$PROMPT_COMMAND}" ;;
          esac
        elif [ -n "${"$"}{ZSH_VERSION:-}" ]; then
          weka_prefix='[%9v] '
          if [ -n "$weka_colour" ]; then weka_prefix="%K{$weka_colour}%F{$WEKA_TEXT_COLOR} %9v %f%k "; fi
          weka_add_label() {
            [[ -o prompt_percent && ${"$"}{WEKA_PROMPT:-} != 0 ]] || return 1
            # Without the user's options, such as ksh_arrays, which changes what an index means.
            emulate -L zsh
            psvar[9]=$WEKA_NAME
            [[ ${"$"}{PS1-} != *'%9v'* ]] || return 1
            # Powerlevel10k draws the first of two lines over whatever is before it.
            if (( ${"$"}{POWERLEVEL9K_LEFT_PROMPT_ELEMENTS[(I)newline]} )) || [[ ${"$"}{POWERLEVEL9K_PROMPT_ON_NEWLINE:-} == true ]]; then
              PS1="${"$"}{PS1-}$weka_prefix"
            else
              PS1="$weka_prefix${"$"}{PS1-}"
            fi
          }
          # A hook that runs after weka_label, as Powerlevel10k's does, can build the prompt anew.
          # This one runs as zsh starts to read the line, after all of them.
          weka_line_init() { if weka_add_label; then zle reset-prompt; fi; }
          # The user's options, such as err_exit, don't apply in here.
          weka_move_label() {
            # zsh runs the hooks of a line-init under the user's options, and fails with sh_glob.
            local weka_hook=1
            [[ -o sh_glob ]] && weka_hook=
            emulate -L zsh
            precmd_functions=(${"$"}{precmd_functions:#weka_label} weka_label)
            if [[ -n $weka_hook && -z ${"$"}{weka_hooked:-} && -o zle ]]; then
              typeset -g weka_hooked=1
              # zsh loads its line editor only as it reads the first line, and the hook needs it.
              zmodload zsh/zle && autoload -Uz add-zle-hook-widget && add-zle-hook-widget line-init weka_line_init
            fi
          }
          weka_label() {
            local weka_status=$?
            weka_move_label
            weka_add_label || :
            [[ -o err_exit ]] && return 0
            return $weka_status
          }
          precmd_functions+=(weka_label)
        fi
      fi`;

/** For any interactive fish. */
export const fishVariables = (dir: string): string =>
  `    if test -r ${dir}/name
${LABEL_VARIABLES.map(([name, file]) => `        set -gx ${name} (command cat ${dir}/${file} 2>/dev/null | string collect)`).join("\n")}
    end`;

/**
 * For fish. It wraps fish_prompt at the first prompt,
 * after the dotfiles have set theirs.
 */
export const FISH_LABEL = `    if test -n "$WEKA_NAME"
        function weka_label --on-event fish_prompt
            functions -e weka_label
            if test "$WEKA_PROMPT" = 0; or not functions -q fish_prompt
                return
            end
            functions -c fish_prompt weka_inner_prompt
            function fish_prompt
                # First, so that it sees the last command's $status and $pipestatus.
                set -l weka_prompt (weka_inner_prompt | string collect -N)
                if test "$WEKA_SHELL" = plain; or test -n "$NO_COLOR"
                    echo -n -s '[' $WEKA_NAME '] '
                else
                    set -l weka_parts (string sub -s 2 -- $WEKA_COLOR $WEKA_TEXT_COLOR | string match -ar ..)
                    printf '\\e[48;2;%d;%d;%d;38;2;%d;%d;%dm' 0x$weka_parts
                    echo -n -s ' ' $WEKA_NAME ' '
                    set_color normal
                    echo -n ' '
                end
                echo -n -s -- $weka_prompt
            end
        end
    end`;
