/** Limits where a dev container can connect to. The rules are set from outside, so code in the container can't change them. */
import { z } from "zod";

import { exec } from "./exec.mts";

/** Lets the container change its own rules. */
const NET_ADMIN = /^(CAP_)?(NET_ADMIN|SYS_ADMIN|ALL)$/i;

const OCTET = "(25[0-5]|2[0-4]\\d|1?\\d?\\d)";
const IPV4 = `${OCTET}(\\.${OCTET}){3}(/(3[0-2]|[12]?\\d))?`;
const LABEL = "[a-z0-9]([a-z0-9-]*[a-z0-9])?";
/** The last part of a name starts with a letter, so an address with a mistake in it isn't a name. */
const NAME = `(${LABEL}\\.)*[a-z]([a-z0-9-]*[a-z0-9])?`;

const allowed = z
  .string()
  .regex(
    new RegExp(`^(${IPV4}|${NAME})$`),
    "use a host name in lowercase, such as pypi.org, or an IPv4 address or range. Wildcards, ports and URLs aren't supported",
  );

export const networkSchema = z
  .union([
    z.literal(false),
    z.strictObject({
      allow: z
        .array(allowed)
        .optional()
        .describe(
          "Hosts to allow besides the default ones: host names, or IPv4 addresses or ranges.",
        ),
      defaults: z
        .boolean()
        .optional()
        .describe(
          "Whether to allow the default hosts: GitHub, Claude Code, npm and VS Code. Defaults to true.",
        ),
    }),
  ])
  .optional()
  .describe(
    "The hosts that the dev container can connect to. `false` turns the allowlist off.",
  );

type NetworkConfig = z.infer<typeof networkSchema>;

export const DEFAULT_HOSTS: readonly string[] = [
  // GitHub
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "uploads.github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
  "release-assets.githubusercontent.com",
  // Claude Code
  "api.anthropic.com",
  "claude.ai",
  "claude.com",
  "downloads.claude.ai",
  "mcp-proxy.anthropic.com",
  "platform.claude.com",
  // npm
  "registry.npmjs.org",
  // VS Code
  "marketplace.visualstudio.com",
  "update.code.visualstudio.com",
  "vscode.download.prss.microsoft.com",
];

const extensionsSchema = z.object({
  customizations: z.object({
    vscode: z.object({ extensions: z.array(z.string()) }),
  }),
});

/** Where VS Code downloads the section's extensions from: each publisher has a host of its own. */
function extensionHosts(devcontainer: unknown): string[] {
  const parsed = extensionsSchema.safeParse(devcontainer);
  if (!parsed.success) return [];
  return parsed.data.customizations.vscode.extensions
    .map((id) => `${id.split(".")[0]?.toLowerCase()}.gallerycdn.vsassets.io`)
    .filter((host) => allowed.safeParse(host).success);
}

/** The hosts that a container can connect to, or undefined for all of them. */
export function allowedHosts(
  network: NetworkConfig,
  devcontainer: unknown,
): string[] | undefined {
  if (network === false) return undefined;
  const defaults =
    network?.defaults === false
      ? []
      : [...DEFAULT_HOSTS, ...extensionHosts(devcontainer)];
  return [...new Set([...defaults, ...(network?.allow ?? [])])];
}

const CHAIN = "WEKA-OUT";
const HOSTS_BEGIN = "# BEGIN WEKA ALLOWED HOSTS";
const HOSTS_END = "# END WEKA ALLOWED HOSTS";

const NO_IPTABLES =
  "the network allowlist needs iptables in the image. Install it, for example with 'apt-get install -y iptables' in a Dockerfile, or turn the allowlist off with \\\"network\\\": false in weka.json";

/**
 * Sets the rules. Its arguments are the allowed hosts, and then the networks to
 * allow, as `net:<range>`, each after the gateway in it, as `not:<address>`.
 *
 * A name's addresses are looked up once and written to /etc/hosts, because many
 * hosts give other addresses each time. One command replaces all the rules, so
 * the container is never open in between.
 *
 * Only replies to connections from outside are allowed without a check. So a
 * connection that was made before the rules were set stops too.
 */
const rulesScript = (root: string): string => `LC_ALL=C
export LC_ALL
PATH=$PATH:/usr/sbin:/sbin
fail() { printf '%s\\n' "$1" >&2; exit 1; }
command -v iptables-restore >/dev/null || fail "${NO_IPTABLES}"
command -v getent >/dev/null || fail "the network allowlist needs getent in the image"
hosts=${root}/etc/hosts
work=$(mktemp -d) || exit 1
trap 'rm -rf "$work"' EXIT

sed -n '/^${HOSTS_BEGIN}$/,/^${HOSTS_END}$/p' "$hosts" > "$work/before"
sed '/^${HOSTS_BEGIN}$/,/^${HOSTS_END}$/d' "$hosts" > "$work/hosts" || exit 1
cat "$work/hosts" > "$hosts" || fail "can't write /etc/hosts"

for entry; do
  case $entry in
    net:* | not:*) ;;
    *[!0-9./]*) { getent ahostsv4 "$entry" | sed 's/[[:space:]].*//' | sort -u > "$work/ip.$entry"; } 2>/dev/null & ;;
  esac
done
wait

{
  echo '*filter'
  echo ':${CHAIN} - [0:0]'
  echo '-A ${CHAIN} -o lo -j ACCEPT'
  echo '-A ${CHAIN} -m conntrack --ctdir REPLY -j ACCEPT'
  # Docker's own resolver, at 127.0.0.11, can send its queries from here, to the servers in a comment.
  for ip in $(sed -n 's/^nameserver//p; s/^# ExtServers://p' ${root}/etc/resolv.conf | grep -oE '([0-9]+\\.){3}[0-9]+' | grep -v '^127\\.'); do
    echo "-A ${CHAIN} -d $ip -p udp --dport 53 -j ACCEPT"
    echo "-A ${CHAIN} -d $ip -p tcp --dport 53 -j ACCEPT"
  done
  for entry; do
    case $entry in
      net:*) echo "-A ${CHAIN} -d \${entry#net:} -j ACCEPT" ;;
      not:*) echo "-A ${CHAIN} -d \${entry#not:} -j REJECT --reject-with icmp-admin-prohibited" ;;
      *[!0-9./]*)
        if [ ! -s "$work/ip.$entry" ]; then
          grep " $entry\\$" "$work/before" | sed 's/ .*//' > "$work/ip.$entry"
        fi
        if [ ! -s "$work/ip.$entry" ]; then echo "$entry" >&3; fi
        while read -r ip; do
          echo "-A ${CHAIN} -d $ip -j ACCEPT"
          echo "$ip $entry" >> "$work/pins"
        done < "$work/ip.$entry"
        ;;
      *) echo "-A ${CHAIN} -d $entry -j ACCEPT" ;;
    esac
  done
  echo '-A ${CHAIN} -j REJECT --reject-with icmp-admin-prohibited'
  echo COMMIT
} 3>&1 > "$work/rules"
iptables-restore -w --noflush < "$work/rules" || fail "iptables refused the rules"
iptables -w -C OUTPUT -j ${CHAIN} 2>/dev/null || iptables -w -I OUTPUT -j ${CHAIN} || exit 1

if [ -s "$work/pins" ]; then
  { cat "$work/hosts"; echo '${HOSTS_BEGIN}'; cat "$work/pins"; echo '${HOSTS_END}'; } > "$work/new"
  cat "$work/new" > "$hosts" || exit 1
fi

# IPv6 is closed. Types 135 and 136 find neighbours, which connections from outside need.
if {
  ip6tables-restore -w --noflush << 'EOF' &&
*filter
:${CHAIN} - [0:0]
-A ${CHAIN} -o lo -j ACCEPT
-A ${CHAIN} -m conntrack --ctdir REPLY -j ACCEPT
-A ${CHAIN} -p ipv6-icmp --icmpv6-type 135 -j ACCEPT
-A ${CHAIN} -p ipv6-icmp --icmpv6-type 136 -j ACCEPT
-A ${CHAIN} -j REJECT --reject-with icmp6-adm-prohibited
COMMIT
EOF
    { ip6tables -w -C OUTPUT -j ${CHAIN} || ip6tables -w -I OUTPUT -j ${CHAIN}; }
} 2>/dev/null; then :
elif grep -qv ' lo$' /proc/net/if_inet6 2>/dev/null; then
  fail "the container has IPv6, and ip6tables can't limit it"
fi
`;

/** Takes the rules away. Without iptables, there are none. */
const OPEN_SCRIPT = `PATH=$PATH:/usr/sbin:/sbin
for tables in iptables ip6tables; do
  while $tables -w -D OUTPUT -j ${CHAIN}; do :; done
done 2>/dev/null
exit 0
`;

const CHECK_SCRIPT = `PATH=$PATH:/usr/sbin:/sbin; iptables -w -C OUTPUT -j ${CHAIN}`;

/** The command that sets the rules. `root` goes before the files it uses, for weka's own tests. */
export function rulesCommand(
  hosts: readonly string[],
  networks: readonly string[] = [],
  root = "",
): { command: string[]; input: string } {
  return {
    command: ["sh", "-s", "--", ...hosts, ...networks],
    input: rulesScript(root),
  };
}

const inspectSchema = z
  .array(
    z.object({
      HostConfig: z
        .object({
          NetworkMode: z.string().nullish(),
          Privileged: z.boolean().nullish(),
          CapAdd: z.array(z.string()).nullish(),
        })
        .nullish(),
      NetworkSettings: z
        .object({
          Networks: z
            .record(
              z.string(),
              z.object({
                Gateway: z.string().nullish(),
                IPAddress: z.string().nullish(),
                IPPrefixLen: z.number().nullish(),
              }),
            )
            .nullish(),
        })
        .nullish(),
    }),
  )
  .length(1);

type Inspected = z.infer<typeof inspectSchema>[number];

function inspect(id: string, cwd: string): Inspected {
  const result = exec("docker", ["inspect", id], { cwd });
  if (!result.ok) throw new Error(`docker inspect failed: ${result.stderr}`);
  return inspectSchema.parse(JSON.parse(result.stdout))[0]!;
}

/** The network that the container uses is another's, such as the host's, whose rules weka must not touch. */
function sharesNetwork(container: Inspected): boolean {
  return /^(host$|container:|ns:)/.test(
    container.HostConfig?.NetworkMode ?? "",
  );
}

/** Arguments for the rules that let a Compose container reach the other services, but not the host. */
function composeNetworks(container: Inspected): string[] {
  const args: string[] = [];
  for (const network of Object.values(
    container.NetworkSettings?.Networks ?? {},
  )) {
    const { Gateway, IPAddress, IPPrefixLen } = network;
    if (Gateway) args.push(`not:${Gateway}`);
    if (IPAddress && IPPrefixLen) args.push(`net:${IPAddress}/${IPPrefixLen}`);
  }
  return args;
}

/** Far longer than it takes, also when no name server answers. */
const TIMEOUT_MS = 120_000;

/** Runs a script as root, with the rights to change the container's network. */
function runPrivileged(
  id: string,
  cwd: string,
  { command, input }: { command: readonly string[]; input: string },
): string {
  const user = ["-i", "-u", "0", "--privileged"];
  const result = exec("docker", ["exec", ...user, id, ...command], {
    cwd,
    input,
    timeoutMs: TIMEOUT_MS,
  });
  if (!result.ok) {
    throw new Error(
      `couldn't limit the dev container's network: ${result.stderr || `exit code ${result.status}`}`,
    );
  }
  return result.stdout;
}

export interface NetworkLimits {
  /** See allowedHosts. */
  hosts: readonly string[] | undefined;
  /** Whether the container is a Compose service. */
  compose: boolean;
}

/** Sets the rules of a running container, or takes them away. Throws when it can't set them. */
export function limitNetwork(
  id: string,
  cwd: string,
  { hosts, compose }: NetworkLimits,
  warn: (text: string) => void,
): void {
  const container = inspect(id, cwd);
  const shares = sharesNetwork(container);
  if (hosts === undefined) {
    const command = ["sh", "-s"];
    if (!shares) runPrivileged(id, cwd, { command, input: OPEN_SCRIPT });
    return;
  }
  if (shares) {
    throw new Error(
      "the network allowlist can't limit a dev container that uses the host's network, or another container's. Give it its own, or turn the allowlist off with \"network\": false in weka.json",
    );
  }
  const { Privileged, CapAdd } = container.HostConfig ?? {};
  if (Privileged === true || CapAdd?.some((name) => NET_ADMIN.test(name))) {
    warn(
      "code in the dev container can turn the network allowlist off, because the container is privileged or can change its network",
    );
  }
  const networks = compose ? composeNetworks(container) : [];
  const missing = runPrivileged(id, cwd, rulesCommand(hosts, networks))
    .split(/\r?\n/)
    .filter(Boolean);
  const effect = "so the dev container can't connect to them";
  if (missing.length > 0 && hosts.every((host) => missing.includes(host))) {
    warn(
      `couldn't look up any of the allowed hosts, ${effect}. Run 'weka up' again when you are online`,
    );
    return;
  }
  // The default ones aren't the user's to fix, and many don't need them all.
  const own = missing.filter((host) => !DEFAULT_HOSTS.includes(host));
  if (own.length > 0) {
    warn(`couldn't look up these allowed hosts, ${effect}: ${own.join(", ")}`);
  }
}

/** Sets the rules of a running container if they are gone, because it was started without weka. */
export function keepNetworkLimited(
  id: string,
  cwd: string,
  limits: NetworkLimits,
  warn: (text: string) => void,
): void {
  if (limits.hosts === undefined) return;
  const user = ["-u", "0", "--privileged"];
  const check = ["sh", "-c", CHECK_SCRIPT];
  if (!exec("docker", ["exec", ...user, id, ...check], { cwd }).ok) {
    limitNetwork(id, cwd, limits, warn);
  }
}
