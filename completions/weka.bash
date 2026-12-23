# <weka-only>
# bash completion for weka, and the function that "weka cd" needs.
#
# To install it, add this line to ~/.bashrc (on macOS, ~/.bash_profile):
#
#   eval "$(weka completion bash)"

# Changes to the folder for "weka cd". Everything else goes to weka as it is.
function weka {
  local arg folder
  if [ "${1-}" != cd ]; then
    command weka "$@"
    return
  fi
  for arg in "$@"; do
    case $arg in -h | --help) command weka "$@"; return ;; esac
  done
  shift
  folder=$(command weka __cd "$@") || return
  builtin cd -- "$folder"
}
# </weka-only>

# Sets $reply to "$1" with a backslash before each character that is special in
# bash. Not with printf %q: it writes $'...' for other letters, which breaks when
# only the part that several names share is inserted, and bash 3.2 leaves out "~".
_weka_escape() {
  reply=$1
  case $1 in *[\ \\\'\"\`\$\&\|\;\<\>\(\)\{\}\[\]\*\?\!\#\~\^]*) ;; *) return ;; esac
  local i char
  reply=
  for ((i = 0; i < ${#1}; i++)); do
    char=${1:i:1}
    case $char in [\ \\\'\"\`\$\&\|\;\<\>\(\)\{\}\[\]\*\?\!\#\~\^]) reply+=\\ ;; esac
    reply+=$char
  done
}

_weka() {
  # Splits the line up to the cursor into words, without their quotes. COMP_WORDS
  # is no use: it is also split at ":" and "=", and keeps the quotes.
  # "start" is where the part that readline replaces begins in the last word.
  local IFS=$' \t\n'
  local line=$COMP_LINE quote= word= char next i start=0 inside=
  if [ "$COMP_POINT" -lt "${#line}" ]; then line=${line:0:COMP_POINT}; fi
  local words
  words=()
  for ((i = 0; i < ${#line}; i++)); do
    char=${line:i:1}
    next=${line:i+1:1}
    if [ "$quote" = "'" ]; then
      if [ "$char" = "'" ]; then quote= start=${#word}; else word+=$char; fi
      continue
    fi
    if [ "$quote" = '"' ]; then
      case $char in
        '"') quote= start=${#word} ;;
        \\)
          case $next in
            '$' | '\' | '"' | '`') word+=$next i=$((i + 1)) ;;
            *) word+=$char ;;
          esac
          ;;
        *) word+=$char ;;
      esac
      continue
    fi
    case $char in
      ' ' | $'\t' | $'\n')
        if [ -n "$inside" ]; then words+=("$word"); fi
        word= start=0 inside=
        continue
        ;;
      "'" | '"') quote=$char start=${#word} ;;
      \\) word+=$next i=$((i + 1)) ;;
      *)
        word+=$char
        case $COMP_WORDBREAKS in
          *"$char"*)
            start=${#word}
            # readline keeps an "@" in the part that it replaces.
            if [ "$char" = "@" ]; then start=$((start - 1)); fi
            ;;
        esac
        ;;
    esac
    inside=1
  done
  words+=("$word")

  COMPREPLY=()
  local output candidate reply
  output=$(command weka __complete "${words[@]:1}" 2>/dev/null)
  while IFS= read -r candidate; do
    if [ -z "$candidate" ]; then continue; fi
    candidate=${candidate:start}
    case $quote in
      "'") candidate=${candidate//\'/\'\\\'\'} ;;
      '"')
        # Nothing can stop "!" from being history expansion inside these quotes.
        case $candidate in *'!'*) continue ;; esac
        candidate=${candidate//\\/\\\\}
        candidate=${candidate//\"/\\\"}
        candidate=${candidate//\$/\\\$}
        candidate=${candidate//\`/\\\`}
        ;;
      *)
        _weka_escape "$candidate"
        candidate=$reply
        ;;
    esac
    # readline doesn't close the quotes when the text already ends in one.
    if [ -n "$quote" ] && [ "${candidate%"$quote"}" != "$candidate" ]; then
      candidate+=$quote
    fi
    COMPREPLY+=("$candidate")
  done <<<"$output"
  # <weka-only>
  case ${words[1]-} in
    cd | path)
      # No file names, which wouldn't be worktrees. compopt needs bash 4. Before
      # that, two choices that share nothing keep the word as it is.
      if [ "${#COMPREPLY[@]}" -eq 0 ]; then
        compopt +o default 2>/dev/null || COMPREPLY=('' ' ')
      fi
      ;;
  esac
  # </weka-only>
}

# "default" completes file names when weka has nothing to offer.
complete -o default -F _weka weka
