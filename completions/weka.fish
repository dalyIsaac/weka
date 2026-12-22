# fish completion for weka.
#
# To install it, run:
#
#   weka completion fish > ~/.config/fish/completions/weka.fish

function __weka_complete
    set -l words (commandline -opc)
    set -l typed (commandline -ct)
    # Removes the quotes, closing one that is still open. It doesn't expand anything.
    set -l current (string unescape -- $typed; or string unescape -- "$typed'"; or string unescape -- "$typed\"")
    set -l candidates (weka __complete $words[2..-1] "$current" 2>/dev/null)
    if test (count $candidates) -gt 0
        # fish quotes what it inserts.
        printf '%s\n' $candidates
    else
        __fish_complete_path "$current"
    end
end

complete -c weka -f -a '(__weka_complete)'
