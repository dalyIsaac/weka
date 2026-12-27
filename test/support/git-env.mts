/** git rejects Node's `\\.\nul` on Windows, so name the null device the way git expects. */
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

/**
 * Environment that makes git ignore the developer's own configuration, so tests
 * never use the GitHub login, sign commits, run hooks from a global template, or pick up their identity.
 * Pass it to every process that runs git, including the weka CLI, which spawns git itself.
 */
export function isolatedGitEnv(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...base,
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_CONFIG_SYSTEM: NULL_DEVICE,
    GIT_CONFIG_NOSYSTEM: "1",
    // Repository-independent settings, which win over any config file.
    GIT_CONFIG_COUNT: "8",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "tag.gpgsign",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "core.fsync",
    GIT_CONFIG_VALUE_2: "none",
    GIT_CONFIG_KEY_3: "gc.auto",
    GIT_CONFIG_VALUE_3: "0",
    GIT_CONFIG_KEY_4: "maintenance.auto",
    GIT_CONFIG_VALUE_4: "false",
    GIT_CONFIG_KEY_5: "core.fsmonitor",
    GIT_CONFIG_VALUE_5: "false",
    GIT_CONFIG_KEY_6: "core.untrackedCache",
    GIT_CONFIG_VALUE_6: "false",
    GIT_CONFIG_KEY_7: "advice.detachedHead",
    GIT_CONFIG_VALUE_7: "false",
    GIT_AUTHOR_NAME: "weka tests",
    GIT_AUTHOR_EMAIL: "weka-tests@example.invalid",
    GIT_COMMITTER_NAME: "weka tests",
    GIT_COMMITTER_EMAIL: "weka-tests@example.invalid",
    GIT_TERMINAL_PROMPT: "0",
    // The developer's GitHub login, which weka gives to dev containers.
    GH_CONFIG_DIR: NULL_DEVICE,
    GH_TOKEN: "",
    GITHUB_TOKEN: "",
    WEKA_GH_TOKEN: "",
  };
}
