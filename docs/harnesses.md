# Harnesses

A harness is a coding agent, or a wrapper around one, that Weka runs in a worktree's dev container.
Claude Code is built in, as `weka claude`.
Add others under [`harnesses`](weka-json.md#harnesses) in `weka.json`.

## Install the program

Weka doesn't install harnesses.
Install them in the image that the dev container uses, for example:

```dockerfile
RUN npm install -g @anthropic-ai/claude-code
```

Don't install them in `postCreateCommand` if they write to a [kept folder](#kept-folders), because Weka sets those up after it runs.

## Sign in to Claude Code

1. Run `claude setup-token` on your machine.
   It needs a Claude subscription, and the token lasts for a year.
2. Set `CLAUDE_CODE_OAUTH_TOKEN` to the token on your machine, for example in your shell's profile.
3. Run `weka claude`.

Weka forwards the token to every repository's dev containers.
A new token works the next time you run a Weka command, without recreating the container.
If you set your first token while the container was running, `weka claude` also turns off Claude Code's login screen.
To run `claude` yourself instead, for example in `weka shell` or VS Code, run `weka up` first.
The token doesn't support Remote Control or claude.ai connectors.

You can also log in inside a container instead.
The login is kept for all the worktrees of that repository.

### Amazon Bedrock and API keys

Weka copies the variables that turn Bedrock on, and choose its region and models, from `env` in your `~/.claude/settings.json`.
It leaves the others there out, such as keys and endpoint URLs.
Claude Code uses these instead of variables with the same names in `weka.json`.

Forward your credentials with the `devcontainer` section:

```jsonc
"devcontainer": {
  "remoteEnv": {
    "AWS_BEARER_TOKEN_BEDROCK": "${localEnv:AWS_BEARER_TOKEN_BEDROCK}",
  },
},
```

If `CLAUDE_CODE_USE_BEDROCK` and `AWS_REGION` are variables on your machine instead, add them in the same way.
Weka doesn't copy `~/.aws`, so `AWS_PROFILE` doesn't work in the container.

Prefer Bedrock's short-term keys, or a long-term key that expires.

Also [allow the provider's host](network.md), for example `bedrock-runtime.us-east-1.amazonaws.com`.

## Variables

`env` lists variables to forward from your machine.
Weka adds them to `remoteEnv` in the generated `devcontainer.json`, by name only, so their values are never written to it.

They reach every process that `weka shell`, `weka exec`, `weka code` and any harness starts, not only the harness that lists them.
VS Code gets them from its own environment, so start it from a shell that has them.
A variable that isn't set on your machine is empty in the container.
The [`env` section](weka-json.md#env) of `weka.json`, and `containerEnv` and `remoteEnv` in its `devcontainer` section, win over a harness's `env`.

## Settings

`copy` lists files and folders in your home folder.
`weka up` copies them into the container's home folder, and so does every command that starts the container.
They replace what is there, and one that is missing on your machine is removed.
So a change made in the container doesn't last, and doesn't reach other worktrees.

An entry can also be an object:

| Key    | Meaning                                                                                     |
| ------ | ------------------------------------------------------------------------------------------- |
| `from` | The path on your machine                                                                    |
| `to`   | The path in the container. Defaults to `from`                                               |
| `omit` | For a JSON file: the top-level keys to leave out                                            |
| `only` | For a JSON file: the only top-level keys to copy. The container's file keeps its other keys |

For Claude Code, Weka copies:

- `settings.json`, without `apiKeyHelper` and most of `env`, because they can hold secrets.
  The [Bedrock settings](#amazon-bedrock-and-api-keys) in `env` are copied.
- `CLAUDE.md`, `agents`, `commands`, `skills` and `themes`
- your own MCP servers from `~/.claude.json`

Weka skips an MCP server when a value in its `env` or `headers` has no `${VARIABLE}` in it, because the value may be a secret.
It doesn't look for secrets in a server's URL or arguments.

A hook, status line or MCP server that runs a program from your machine only works if the container has it too.
Claude Code installs the plugins that `settings.json` enables when it starts.

Weka also marks the worktree's folder in the container as trusted, so Claude Code doesn't ask.
The repository's own Claude Code settings and MCP servers then apply straight away.

## Kept folders

`persist` lists folders in the container's home folder to keep when the container is recreated.
They are in one Docker volume for each repository, which all of its worktrees share.
For Claude Code, that is `~/.claude`, which holds its history.
`weka rm` and `weka prune` keep the volume.

To delete it, remove the repository's containers, then find the volume and remove it:

```sh
docker volume ls --filter label=weka.repo
docker volume rm <name>
```

## What is protected

- Weka never copies Claude Code's `.credentials.json`, and never mounts your `~/.claude`.
- Values of forwarded variables aren't in the generated files, or in what `docker inspect` shows.

What isn't protected:

- **Code in the container can read the forwarded variables**, including your Claude token.
  Keeping the token out would need a proxy that adds it to each request.
  Weka doesn't have one, because [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance) don't let other developers' tools handle Claude subscription logins that way.
- Forwarded values can show up in your machine's process list while a command runs.
- **Claude Code's own [Bash sandbox](https://code.claude.com/docs/en/sandboxing) is off**, unless your settings turn it on.
  Docker's default seccomp profile stops it from starting, and a weaker profile would make the container less secure for everything in it.
  The container and its [network allowlist](network.md) limit Claude's commands instead.
- Code in one worktree's container can change the kept folders, which the repository's other worktrees use.
  That includes installed plugins.
  The same goes for [shell history](commands.md#shell-history).
- A repository's `weka.json` chooses what is copied from your home folder, and its `initializeCommand` runs on your machine.
  Only run `weka up` in repositories that you trust.
