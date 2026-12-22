#compdef weka
# zsh completion for weka.
#
# To install it, add these lines to ~/.zshrc. Leave out the first one if your
# ~/.zshrc, or a framework that it loads, already runs compinit:
#
#   autoload -Uz compinit && compinit
#   eval "$(weka completion zsh)"
#
# Or save it as a file named _weka in a folder in $fpath, before compinit runs.

_weka() {
  local output
  local -a candidates
  # (Q) removes quotes, and doesn't expand anything.
  output=$(weka __complete "${(@Q)words[2,CURRENT-1]}" "${(Q)PREFIX}" 2>/dev/null)
  if [[ -z $output ]]; then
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
