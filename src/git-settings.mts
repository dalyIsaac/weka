/** The host's git settings that a dev container needs, and how it gets them. */
import { homedir } from "node:os";
import { join } from "node:path";

import { exec } from "./exec.mts";
import { CREDENTIAL_HELPER, FORWARDED_TOKEN, TOKEN_SCRIPT } from "./github.mts";
import { quote } from "./title-bar.mts";

/** Where weka's files are in the container. */
const DIR = "/etc/weka";
/** Settings that win over every other file. containerEnv includes it. */
export const GIT_SETTINGS = `${DIR}/gitconfig`;
/** Settings that the container user's own files win over. */
const GIT_DEFAULTS = `${DIR}/gitconfig-defaults`;
/** The GitHub login, which the system config includes first. Empty without one. */
const GIT_LOGIN = `${DIR}/gitconfig-login`;
/** What git runs to sign. */
const SIGN = `${DIR}/sign`;
/** Passes requests to sign, and for the GitHub token, on to the host. See signer.mts. */
export const SIGN_RELAY = `${DIR}/sign-relay`;
/** Holds the requests. It belongs to the dev container's user. */
export const SIGN_DIR = `${DIR}/signing`;

/** What a request holds when it asks for the GitHub token rather than a signature. */
export const TOKEN_REQUEST = "weka github-token\n";
/** Marks the `gh` that weka writes, so that it is never taken for the real one. */
const GH_MARKER = "# weka-gh-wrapper";

export type Format = "openpgp" | "ssh" | "x509";

const PROGRAMS: Record<Format, string> = {
  openpgp: "gpg",
  ssh: "ssh-keygen",
  x509: "gpgsm",
};

/** How to sign on the host. */
export interface Signing {
  format: Format;
  program: string;
  /** user.signingKey. */
  key: string | undefined;
  /** gpg.ssh.defaultKeyCommand, for when there is no key. */
  keyCommand: string | undefined;
}

export interface HostGit {
  /** Undefined when the host isn't set up to sign. */
  signing: Signing | undefined;
  /** Settings for GIT_DEFAULTS, by key. */
  defaults: Record<string, string>;
}

/** The scopes that code in a container can't change. It can write the repository's own config. */
const TRUSTED = new Set(["system", "global", "command"]);

const DEFAULTS = new Set([
  "user.name",
  "user.email",
  "commit.gpgsign",
  "tag.gpgsign",
  "tag.forcesignannotated",
]);

const isTrue = (value: string | undefined): boolean =>
  value !== undefined && !/^(false|no|off|0|)$/i.test(value);

/** Expands `~/`, as git does in paths. */
function expand(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

type Settings = ReadonlyMap<string, string>;

/** The settings in what `git config --list --show-scope --null` printed: all, and only the trusted ones. */
function readSettings(output: string): { all: Settings; trusted: Settings } {
  const all = new Map<string, string>();
  const trusted = new Map<string, string>();
  const parts = output.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const entry = parts[i + 1] ?? "";
    const end = entry.indexOf("\n");
    // A key without a value is true.
    const key = end === -1 ? entry : entry.slice(0, end);
    const value = end === -1 ? "true" : entry.slice(end + 1);
    all.set(key, value);
    if (TRUSTED.has(parts[i] ?? "")) trusted.set(key, value);
  }
  return { all, trusted };
}

/** The host's signing program for a format, as git picks it. */
function programFor(format: Format, trusted: Settings): string {
  const program =
    trusted.get(`gpg.${format}.program`) ??
    (format === "openpgp" ? trusted.get("gpg.program") : undefined);
  return expand(program || PROGRAMS[format]);
}

/**
 * Reads what `git config --list --show-scope --null` printed. Programs come only
 * from the user's own files, because the host runs them. The repository's config
 * can pick the format and the key, which many people set for each repository.
 */
export function parseHostGit(output: string): HostGit {
  const { all, trusted } = readSettings(output);
  const defaults = Object.fromEntries(
    [...trusted].filter(([name]) => DEFAULTS.has(name)),
  );
  const key = all.get("user.signingkey") || undefined;
  const keyCommand = trusted.get("gpg.ssh.defaultkeycommand");
  const signs =
    key !== undefined ||
    keyCommand !== undefined ||
    ["commit.gpgsign", "tag.gpgsign"].some((name) => isTrue(all.get(name)));
  if (!signs) return { signing: undefined, defaults };

  const given = all.get("gpg.format");
  const format = given === "ssh" || given === "x509" ? given : "openpgp";
  return {
    signing: {
      format,
      program: programFor(format, trusted),
      key: key && expand(key),
      keyCommand,
    },
    defaults,
  };
}

/** The host's settings for a worktree, which its own conditional includes can depend on. */
export function hostGit(worktree: string): HostGit {
  const args = ["config", "--list", "--show-scope", "--null"];
  const result = exec("git", args, { cwd: worktree });
  return parseHostGit(result.ok ? result.stdout : "");
}

/** Settings as the text of a git config file. The keys are weka's own. */
export function gitConfigText(
  settings: ReadonlyArray<readonly [key: string, value: string]>,
): string {
  return settings
    .map(([key, value]) => {
      const start = key.indexOf(".");
      const end = key.lastIndexOf(".");
      const section = key.slice(0, start);
      const name =
        start === end
          ? `[${section}]`
          : `[${section} "${key.slice(start + 1, end)}"]`;
      const escaped = value
        .replaceAll("\\", "\\\\")
        .replaceAll('"', '\\"')
        .replaceAll("\n", "\\n")
        .replaceAll("\t", "\\t");
      return `${name}\n\t${key.slice(end + 1)} = "${escaped}"\n`;
    })
    .join("");
}

/** The settings for GIT_SETTINGS. */
function settingsFor(
  signing: Signing | undefined,
  githubToken: boolean,
): [key: string, value: string][] {
  const github = "url.https://github.com/.insteadof";
  return [
    // The container has the token, but not the host's SSH keys.
    ...(githubToken
      ? ([
          [github, "git@github.com:"],
          [github, "ssh://git@github.com/"],
        ] as [string, string][])
      : []),
    ...(signing === undefined
      ? []
      : ([
          ["gpg.format", signing.format],
          [`gpg.${signing.format}.program`, SIGN],
          // The host picks the key. git needs one that looks like a key.
          [
            "user.signingkey",
            signing.format === "ssh" ? "ssh-ed25519 weka" : "weka",
          ],
        ] as [string, string][])),
  ];
}

/** Defines `alive`: whether process $1 is the relay. Its number may belong to another process by now. */
const ALIVE = `alive() { [ -n "$1" ] && grep -q ${SIGN_RELAY} "/proc/$1/cmdline" 2>/dev/null; }`;

/**
 * Signs what git gives it, as gpg or ssh-keygen would, by asking the relay.
 * Anything else, such as a check, goes to the real program in the container.
 */
const signScript = (dir: string, program: string): string => `#!/bin/sh
# 'weka up' writes this file. git runs it to sign, and your own machine makes the signature.
fail() { printf 'weka: %s\\n' "$1" >&2; exit 1; }
${ALIVE}
file=
case " $* " in
  *' -Y sign '*) for file; do :; done ;;
  *' -bsau '*) ;;
  *) exec ${program} "$@" ;;
esac
# The folder is its owner's to change, so no other user, root included, may work in it.
[ -O ${dir} ] || fail "only the dev container's user can sign"
pid=$(cat ${dir}/pid 2>/dev/null)
gone="can't sign, because weka isn't running on your machine for this container. Run 'weka up' there."
alive "$pid" || fail "$gone"
job=$(mktemp -d ${dir}/job.XXXXXX) || exit 1
trap 'rm -rf "$job"' EXIT
trap 'exit 130' HUP INT TERM
if [ -n "$file" ]; then base64 < "$file"; else base64; fi | tr -d '\\r\\n' > "$job/payload"
echo "\${job##*/}" > ${dir}/queue
until [ -e "$job/done" ]; do
  alive "$pid" || fail "$gone"
  sleep 0.1
done
if [ ! -s "$job/ok" ]; then fail "your machine couldn't sign: $(cat "$job/error" 2>/dev/null)"; fi
if [ -n "$file" ]; then
  cat "$job/ok" > "$file.sig"
else
  cat "$job/ok"
  # git looks for this line.
  printf '\\n[GNUPG:] SIG_CREATED \\n' >&2
fi
`;

/**
 * Prints GH_TOKEN, or GITHUB_TOKEN without it. In place of the token that weka
 * forwarded, which stops working once the host's \`gh\` refreshes it, it asks the
 * relay for the current one. It keeps the old one when weka can't answer. It
 * also asks without any token, as in a VS Code that didn't get one, unless
 * \`gh auth login\` in the container stored a login that \`gh\` would drop for a
 * token: one for github.com or a ghe.com domain.
 */
const tokenScript = (dir: string): string => `#!/bin/sh
# 'weka up' writes this file.
${ALIVE}
umask 022
t=\${GH_TOKEN:-$GITHUB_TOKEN}
ask=
if [ -n "$t" ]; then
  if [ "$t" = "$${FORWARDED_TOKEN}" ]; then ask=1; fi
else
  hosts="\${GH_CONFIG_DIR:-\${XDG_CONFIG_HOME:-$HOME/.config}/gh}/hosts.yml"
  if [ ! -e "$hosts" ]; then
    ask=1
  elif [ -r "$hosts" ]; then
    # A login, not only settings for the host, such as git_protocol. Also as
    # edited by hand: with quotes, comments, CRLF or braces on the host's line.
    awk '/^[^ #\\r]/ { host = /^.?(github\\.com|[^ #]+\\.ghe\\.com).?:/ } host && /(^ +|[{,] *)[^ #]?(oauth_token|users?)[^ ]?:/ { found = 1 } END { exit !found }' "$hosts" 2>/dev/null
    # Not when awk is missing or fails, as a login may be there.
    if [ $? = 1 ]; then ask=1; fi
  fi
fi
pid=$(cat ${dir}/pid 2>/dev/null)
# Only the folder's owner: root mustn't write where another user can put links.
if [ -n "$ask" ] && [ -O ${dir} ] && alive "$pid" && job=$(mktemp -d ${dir}/job.XXXXXX 2>/dev/null); then
  trap 'rm -rf "$job"' EXIT
  trap 'exit 130' HUP INT TERM
  printf '${TOKEN_REQUEST.replace("\n", "\\n")}' | base64 | tr -d '\\r\\n' > "$job/payload"
  echo "\${job##*/}" > ${dir}/queue
  i=0
  while [ ! -e "$job/done" ] && [ "$i" -lt 600 ] && alive "$pid"; do sleep 0.1; i=$((i + 1)); done
  if [ -s "$job/ok" ]; then t=$(cat "$job/ok"); fi
fi
printf %s "$t"
`;

/** Runs the image's \`gh\` with the current token. */
const ghScript = (tokenFile: string): string => `#!/bin/sh
${GH_MARKER}: 'weka up' writes this file.
# \`gh auth login\` refuses to run with a token in its environment.
if [ -x ${tokenFile} ] && { [ "$1" != auth ] || case " $* " in *" login "*) false ;; esac; }; then
  t=$(${tokenFile})
  # Only a swapped token counts as forwarded, never one that was set here.
  if [ "$t" != "\${GH_TOKEN:-$GITHUB_TOKEN}" ]; then export GH_TOKEN="$t" ${FORWARDED_TOKEN}="$t"; fi
fi
exec "$(readlink -f "$0").weka-real" "$@"
`;

/**
 * Puts ghScript where \`gh\` is, so that it runs whatever PATH a process has. A
 * failure leaves \`gh\` as it was, and the rest of the set-up goes on.
 */
function wrapGh(tokenFile: string): string[] {
  const script = ghScript(tokenFile);
  const marked = `grep -q ${quote(`^${GH_MARKER}`)} "$gh"`;
  return [
    "gh=$(command -v gh || true)",
    // A link to weka's script works as it is.
    `if [ -n "$gh" ] && ! { [ -L "$gh" ] && ${marked}; }; then`,
    // A new name each time: root mustn't write through a link that was put there.
    '  new=$(mktemp "$gh.XXXXXX") &&',
    `    printf %s ${quote(script)} > "$new" &&`,
    '    chmod 755 "$new" &&',
    `    { ${marked} || mv -f "$gh" "$gh.weka-real"; } &&`,
    '    mv -f "$new" "$gh" || rm -f "$new"',
    "fi",
  ];
}

/**
 * Prints each request as `<job> <payload>`, and reads `<job> ok|error <text>`
 * back, with the payload and the text in base64. It stops when weka on the host
 * does, which closes its stdin. With `keep`, it leaves one that runs already.
 */
const relayScript = (dir: string): string => `# 'weka up' writes this file.
${ALIVE}
cd ${dir} || exit 1
pid=$(cat pid 2>/dev/null)
if alive "$pid"; then
  if [ "$1" = keep ]; then exit 0; fi
  kill "$pid"
fi
umask 077
rm -rf job.* queue
mkfifo queue || exit 1
# Open for writing too, so that reading never ends.
exec 3<>queue 4<&0
echo $$ > pid
{
  while read -r job status text; do
    if [ -d "$job" ]; then
      printf %s "$text" | base64 -d > "$job/$status"
      : > "$job/done"
    fi
  done
  if alive $$; then kill $$; fi
} <&4 3<&- >/dev/null 2>&1 &
exec 4<&- </dev/null
while read -r job <&3; do
  case $job in *[!A-Za-z0-9.]*) continue ;; esac
  if [ -s "$job/payload" ]; then printf '%s %s\\n' "$job" "$(cat "$job/payload")"; fi
done
`;

/** The shell lines that add `path`, a shell word, to git's safe.directory. */
const trust = (path: string): string[] => [
  `if ! git config --system --get-all safe.directory 2>/dev/null | grep -qxF -- ${path}; then`,
  `  git config --system --add safe.directory ${path}`,
  "fi",
];

/**
 * The root script that has git trust the workspace, $1, whoever owns it. The
 * containerEnv setting isn't enough: a tool can clear `GIT_*` variables before
 * it runs git, and older versions of git ignore safe.directory there.
 */
export const TRUST_SCRIPT = [
  "set -e",
  "command -v git >/dev/null || exit 0",
  ...trust('"$1"'),
  "",
].join("\n");

/** A folder as git compares it with safe.directory: without a trailing slash. */
export const trustedPath = (folder: string): string =>
  folder.replace(/\/+$/, "") || "/";

export interface GitSetUp {
  host: HostGit;
  githubToken: boolean;
  /** Whether that token is the host's own login, which the container can ask for again. */
  githubLogin: boolean;
  /** The id of the dev container's user. */
  uid: string;
  /** The workspace folder in the container. */
  folder: string;
}

/**
 * The shell lines that have the system config include `path` before anything
 * else. git asks credential helpers in the order it reads them, so this puts
 * weka's before those of VS Code. `git config` can only append, but it can name
 * the file, past any link, by giving it to an editor.
 */
function includeFirst(path: string): string[] {
  const block = quote(`[include]\\n\\tpath = ${path}\\n`);
  // git only takes a byte order mark at the start of a file, so it goes.
  const bom = `"1s/^$(printf '\\357\\273\\277')//"`;
  const earlier = quote(`\\|^\tpath = ${path}$|d`);
  return [
    "  system=$(GIT_EDITOR=echo git config --system --edit)",
    `  if [ "$(head -n 2 "$system" 2>/dev/null)" != "$(printf ${block})" ]; then`,
    // git's own lock, so that no `git config` writes at the same time.
    "    tries=0",
    '    until (set -C; : > "$system.lock") 2>/dev/null; do',
    "      tries=$((tries + 1))",
    `      [ "$tries" -lt 50 ] || { echo "weka: can't lock $system" >&2; exit 1; }`,
    "      sleep 0.1",
    "    done",
    `    trap 'rm -f "$system.lock"' EXIT`,
    "    trap 'exit 130' HUP INT TERM",
    // For its mode, which the next line keeps.
    '    if [ -e "$system" ]; then cp -p "$system" "$system.lock"; fi',
    `    { printf ${block}; if [ -e "$system" ]; then sed -e ${bom} -e ${earlier} "$system"; fi; } > "$system.lock"`,
    // In one step, so that a failure or a reader never gets part of the file.
    '    mv -f "$system.lock" "$system"',
    "    trap - EXIT",
    "  fi",
  ];
}

/**
 * The root script that gives the container its settings. It replaces those of the
 * last time. `root` goes before every path, for weka's own tests.
 */
export function gitSetUpScript(
  { host, githubToken, githubLogin, uid, folder }: GitSetUp,
  root = "",
): string {
  const { signing, defaults } = host;
  const at = (path: string): string => `${root}${path}`;
  const dir = at(SIGN_DIR);
  const inRoot = (text: string): string =>
    root === "" ? text : text.replaceAll(DIR, at(DIR));
  const files: [path: string, text: string][] = [
    [GIT_SETTINGS, inRoot(gitConfigText(settingsFor(signing, githubToken)))],
    [GIT_DEFAULTS, gitConfigText(Object.entries(defaults))],
    [GIT_LOGIN, inRoot(gitConfigText(githubToken ? [CREDENTIAL_HELPER] : []))],
  ];
  const relays = signing !== undefined || githubLogin;
  if (signing !== undefined) {
    files.push([SIGN, inRoot(signScript(SIGN_DIR, PROGRAMS[signing.format]))]);
  }
  if (githubLogin) {
    files.push([TOKEN_SCRIPT, inRoot(tokenScript(SIGN_DIR))]);
  }
  if (relays) files.push([SIGN_RELAY, inRoot(relayScript(SIGN_DIR))]);
  const write = files.map(([path, text]) => {
    const target = quote(at(path));
    // Moved into place, because a shell reads a script while it runs it.
    return `printf %s ${quote(text)} > ${target}.new && mv -f ${target}.new ${target}`;
  });
  return [
    "set -e",
    "umask 022",
    `mkdir -p ${quote(at(DIR))}`,
    ...write,
    ...(signing === undefined
      ? [`rm -f ${quote(at(SIGN))}`]
      : [`chmod 755 ${quote(at(SIGN))}`]),
    ...(githubLogin
      ? [`chmod 755 ${quote(at(TOKEN_SCRIPT))}`]
      : [`rm -f ${quote(at(TOKEN_SCRIPT))}`]),
    ...(!relays
      ? [
          // Ends one that still serves, such as for a login that isn't forwarded now.
          inRoot(ALIVE),
          `pid=$(cat ${quote(`${dir}/pid`)} 2>/dev/null || true)`,
          'if alive "$pid"; then kill "$pid"; fi',
          `rm -f ${quote(at(SIGN_RELAY))}`,
        ]
      : [
          `mkdir -p ${quote(dir)}`,
          `chmod 700 ${quote(dir)}`,
          `chown ${uid} ${quote(dir)}`,
        ]),
    "if command -v git >/dev/null; then",
    `  if ! git config --system --get-all include.path 2>/dev/null | grep -qxF ${quote(at(GIT_DEFAULTS))}; then`,
    `    git config --system --add include.path ${quote(at(GIT_DEFAULTS))}`,
    "  fi",
    ...includeFirst(at(GIT_LOGIN)),
    // Again, because the config's commands may have installed git.
    ...trust(quote(trustedPath(folder))),
    "fi",
    ...(githubLogin ? wrapGh(at(TOKEN_SCRIPT)) : []),
    "",
  ].join("\n");
}
