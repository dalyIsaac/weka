# bash completion for weka.
#
# To install it, add this line to ~/.bashrc (on macOS, ~/.bash_profile):
#
#   eval "$(weka completion bash)"

_weka() {
  # Splits the line up to the cursor into words, without their quotes. COMP_WORDS
  # is no use: it is also split at ":" and "=", and keeps the quotes.
  # "start" is where the part that readline replaces begins in the last word.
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
        case $COMP_WORDBREAKS in *"$char"*) start=${#word} ;; esac
        ;;
    esac
    inside=1
  done
  words+=("$word")

  COMPREPLY=()
  local output candidate
  output=$(weka __complete "${words[@]:1}" 2>/dev/null)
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
      *) if [ -n "$candidate" ]; then printf -v candidate %q "$candidate"; fi ;;
    esac
    COMPREPLY+=("$candidate")
  done <<<"$output"
}

# "default" completes file names when weka has nothing to offer.
complete -o default -F _weka weka
