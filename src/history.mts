import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";

import {
  linkFolders,
  runScript,
  type InContainer,
} from "./container-links.mts";
import { slugify } from "./names.mts";
import { stateDir } from "./ports.mts";

/** Where the repository's history folder is mounted in its containers. */
export const HISTORY_DIR = "/weka/history";

/** Where fish keeps its history, in the home folder and in the shared one. */
const FISH_DIR = ".local/share/fish";

/**
 * The folder on this machine with the shell history of a repository's
 * worktrees. `repo` is the primary clone's canonical path. The name of its
 * folder is only there for people.
 */
export function historyFolder(repo: string, state = stateDir()): string {
  const hash = createHash("sha256").update(repo, "utf8").digest("hex");
  const name = slugify(basename(repo)).slice(0, 40);
  return join(state, "history", `${name}-${hash.slice(0, 16)}`);
}

/**
 * Makes the folder, readable only by the user. A container can't start without
 * it. fish's folder is made here too: made in a container that runs as root, it
 * would be root's, and the user couldn't delete it.
 */
export function createHistoryFolder(folder: string): void {
  try {
    mkdirSync(join(folder, FISH_DIR), { recursive: true, mode: 0o700 });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`can't make the shell history folder: ${reason}`, {
      cause: error,
    });
  }
}

/**
 * Prepares the container's user for the shared folder, and returns their id for
 * historyBlock. fish has no setting for the file, and replaces a link to it
 * when it saves, so the folder that holds it is linked.
 */
export function setUpHistory(container: InContainer): string {
  const uid = runScript(
    container,
    container.user,
    'if ! [ -w "$1" ]; then echo "$(id -un) can\'t write to $1" >&2; exit 1; fi; id -u',
    [HISTORY_DIR],
  );
  // It becomes part of a script that root writes.
  if (!/^\d+$/.test(uid)) throw new Error(`unexpected user id: ${uid}`);
  linkFolders(container, HISTORY_DIR, [FISH_DIR]);
  return uid;
}

/**
 * What goes in bash's and zsh's startup files, so that they keep their history
 * in `dir` and save each command as it runs: weka recreating the container
 * kills them. Only for the dev container's user, because another user's files
 * there, such as root's, would lock that user out.
 *
 * bash has its default HISTFILE by now, and any other one is the user's choice.
 * zsh waits for the first prompt, because most .zshrc files set a HISTFILE in
 * the home folder, which is lost with the container. With share_history, zsh
 * reads the new file by itself.
 */
export function historyBlock(uid: string, dir = HISTORY_DIR): string {
  return `case $- in
  *i*)
    if [ "\${EUID:-}" = '${uid}' ] && [ -w '${dir}' ]; then
      if [ -n "\${BASH_VERSION:-}" ]; then
        if [ "\${HISTFILE:-}" = "$HOME/.bash_history" ]; then
          HISTFILE='${dir}/.bash_history'
          weka_save_history() { local weka_status=$?; history -a; return $weka_status; }
          PROMPT_COMMAND="\${PROMPT_COMMAND:+$PROMPT_COMMAND
}weka_save_history"
        fi
      elif [ -n "\${ZSH_VERSION:-}" ]; then
        weka_history() {
          precmd_functions=(\${precmd_functions:#weka_history})
          case \${HISTFILE:-} in '' | "$HOME"/*) ;; *) return ;; esac
          HISTFILE='${dir}/.zsh_history'
          if [ "\${SAVEHIST:-0}" -eq 0 ]; then HISTSIZE=10000 SAVEHIST=10000; fi
          if [[ -o share_history ]]; then return; fi
          if [ -e "$HISTFILE" ]; then fc -R "$HISTFILE"; fi
          if ! [[ -o inc_append_history_time ]]; then setopt inc_append_history; fi
        }
        precmd_functions+=(weka_history)
      fi
    fi
    ;;
esac`;
}
