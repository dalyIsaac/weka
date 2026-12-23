# <weka-only>
# fish completion for weka, and the function that "weka cd" needs.
#
# To install it, add this line to ~/.config/fish/config.fish:
#
#   weka completion fish | source
#
# A file in ~/.config/fish/completions isn't enough: fish only loads it at the
# first completion, so "weka cd" wouldn't work before that.

# Changes to the folder for "weka cd". Everything else goes to weka as it is.
function weka
    if test "$argv[1]" != cd; or contains -- -h $argv; or contains -- --help $argv
        command weka $argv
        return
    end
    set -l folder (command weka __cd $argv[2..-1]); or return
    cd "$folder"
end
# </weka-only>

function __weka_complete
    set -l words (commandline -opc)
    set -l typed (commandline -ct)
    # Removes the quotes, closing one that is still open. It doesn't expand anything.
    set -l current (string unescape -- $typed; or string unescape -- "$typed'"; or string unescape -- "$typed\"")
    set -l candidates (command weka __complete $words[2..-1] "$current" 2>/dev/null)
    if test (count $candidates) -gt 0
        # fish quotes what it inserts.
        printf '%s\n' $candidates
    else
        # <weka-only>
        # A file name wouldn't be a worktree.
        if contains -- "$words[2]" cd path
            return
        end
        # </weka-only>
        __fish_complete_path "$current"
    end
end

complete -c weka -f -a '(__weka_complete)'
