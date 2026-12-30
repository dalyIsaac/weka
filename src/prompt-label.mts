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
          weka_label() {
            local weka_status=$?
            if [ -z "${"$"}{weka_label_last:-}" ]; then
              weka_label_last=1
              case $(declare -p PROMPT_COMMAND 2>/dev/null) in
                'declare -a'*) PROMPT_COMMAND+=(weka_label) ;;
                *) PROMPT_COMMAND="${"$"}{PROMPT_COMMAND-}"$'\n'weka_label ;;
              esac
            fi
            if [ "${"$"}{WEKA_PROMPT:-}" != 0 ]; then
              case ${"$"}{PS1-} in
                *'${"$"}{WEKA_NAME}'*) ;;
                *) PS1="$weka_prefix${"$"}{PS1-}" ;;
              esac
            fi
            case $- in *e*) return 0 ;; esac
            return $weka_status
          }
          PROMPT_COMMAND="weka_label${"$"}{PROMPT_COMMAND:+
$PROMPT_COMMAND}"
        elif [ -n "${"$"}{ZSH_VERSION:-}" ]; then
          weka_prefix='[%9v] '
          if [ -n "$weka_colour" ]; then weka_prefix="%K{$weka_colour}%F{$WEKA_TEXT_COLOR} %9v %f%k "; fi
          weka_label() {
            precmd_functions=(${"$"}{precmd_functions:#weka_label} weka_label)
            if [ "${"$"}{WEKA_PROMPT:-}" != 0 ]; then
              psvar[9]=$WEKA_NAME
              case ${"$"}{PS1-} in
                *'%9v'*) ;;
                *) PS1="$weka_prefix${"$"}{PS1-}" ;;
              esac
            fi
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
            function weka_return
                return $argv[1]
            end
            function fish_prompt
                set -l weka_status $status
                if test "$WEKA_SHELL" = plain; or test -n "$NO_COLOR"
                    echo -n -s '[' $WEKA_NAME '] '
                else
                    set -l weka_parts (string sub -s 2 -- $WEKA_COLOR $WEKA_TEXT_COLOR | string match -ar ..)
                    printf '\\e[48;2;%d;%d;%d;38;2;%d;%d;%dm' 0x$weka_parts
                    echo -n -s ' ' $WEKA_NAME ' '
                    set_color normal
                    echo -n ' '
                end
                weka_return $weka_status
                weka_inner_prompt
            end
        end
    end`;
