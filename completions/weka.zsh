#compdef weka
# <weka-only>
# zsh completion for weka, and the function that "weka cd" needs.
#
# To install it, add these lines to ~/.zshrc. Leave out the first one if your
# ~/.zshrc, or a framework that it loads, already runs compinit:
#
#   autoload -Uz compinit && compinit
#   eval "$(weka completion zsh)"
#
# Or save it as a file named _weka in a folder in $fpath, before compinit runs.
# "weka cd" then only works after the first completion in each shell.

# Changes to the folder for "weka cd". Everything else goes to weka as it is.
function weka {
  if [[ ${1-} != cd ]]; then
    command weka "$@"
    return
  fi
  if (( ${@[(I)(-h|--help)]} )); then
    command weka "$@"
    return
  fi
  shift
  local folder
  folder=$(command weka __cd "$@") || return
  builtin cd -- "$folder"
}
# </weka-only>

_weka() {
  local output
  local -a candidates
  # (Q) removes quotes, and doesn't expand anything.
  output=$(command weka __complete "${(@Q)words[2,CURRENT-1]}" "${(Q)PREFIX}" 2>/dev/null)
  if [[ -z $output ]]; then
    # <weka-only>
    # A file name wouldn't be a worktree.
    if [[ ${words[2]} == (cd|path) ]]; then return 1; fi
    # </weka-only>
    _files
    return
  fi
  candidates=("${(@f)output}")
  # compadd quotes what it inserts.
  compadd -a candidates
}

if [[ ${funcstack[1]} == _weka ]]; then
  _weka "$@"
else
  compdef _weka weka
fi
