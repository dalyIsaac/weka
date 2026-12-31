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

The image needs [Claude Code](#install-the-program), whichever way you sign in:

- with a [Claude subscription](#claude-subscription)
- with [Amazon Bedrock](#amazon-bedrock)
- with an [API key or another provider](#api-keys-and-other-providers)

### Claude subscription

This needs nothing in `weka.json`.

1. Run `claude setup-token` on your machine.
   It prints a token, which lasts for a year, and doesn't save it.
2. [Set](#set-a-variable-on-your-machine) `WEKA_CLAUDE_CODE_OAUTH_TOKEN` to the token.
3. Run `weka claude`.

Weka forwards the token to every repository's dev containers, as `CLAUDE_CODE_OAUTH_TOKEN`.
Claude Code on your machine, including its VS Code extension, doesn't read the `WEKA_` variable, so it keeps its own login.
Weka also forwards `CLAUDE_CODE_OAUTH_TOKEN` from your machine when the `WEKA_` variable is empty or isn't set, but Claude Code on your machine uses that one too.

A new token works the next time you run a Weka command, without recreating the container.
If you set your first token while the container was running, `weka claude` also turns off Claude Code's login screen.
To run `claude` yourself instead, for example in `weka shell` or VS Code, run `weka up` first.
Also run it after you switch from one variable to the other, so that VS Code uses the new one.
It doesn't recreate the container.
The token doesn't support Remote Control or claude.ai connectors.

You can also log in inside a container instead.
The login is kept for all the worktrees of that repository.

### Amazon Bedrock

This needs an [Amazon Bedrock API key](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html), and an AWS account that can use Anthropic's models.
Prefer a short-term key, or a long-term key that expires.

1. Turn Bedrock on and set your region in `~/.claude/settings.json` on your machine:

   ```json
   {
     "env": {
       "CLAUDE_CODE_USE_BEDROCK": "1",
       "AWS_REGION": "us-east-1"
     }
   }
   ```

2. In `weka.json`, forward the key and [allow](network.md) Bedrock's hosts for your region:

   ```jsonc
   "network": {
     "allow": [
       "bedrock.us-east-1.amazonaws.com",
       "bedrock-runtime.us-east-1.amazonaws.com",
     ],
   },
   "devcontainer": {
     "remoteEnv": {
       "AWS_BEARER_TOKEN_BEDROCK": "${localEnv:AWS_BEARER_TOKEN_BEDROCK}",
     },
   },
   ```

3. [Set](#set-a-variable-on-your-machine) `AWS_BEARER_TOKEN_BEDROCK` to the key on your machine.
4. Run `weka up`, and then `weka claude`.

A new key works the next time you run `weka claude`.
After a change to `settings.json`, run `weka up` again.

Weka copies the variables that turn Bedrock on, and choose its region and models, from `env` in that file.
It leaves the others there out, such as keys and endpoint URLs.
Claude Code uses these instead of variables with the same names in `weka.json`.

If `CLAUDE_CODE_USE_BEDROCK` and `AWS_REGION` are variables on your machine instead, add them to `remoteEnv` in the same way as the key.
Weka doesn't copy `~/.aws`, so `AWS_PROFILE` doesn't work in the container.

#### Choose a model

Claude Code chooses a model unless you name one.
If your account can't use that model, or you want another, add its Bedrock ID to `env` in `~/.claude/settings.json`, and run `weka up`:

```json
"ANTHROPIC_MODEL": "us.anthropic.claude-sonnet-4-6"
```

For only one session, use `weka claude -- --model <id>` instead.

[Claude Code's Bedrock guide](https://code.claude.com/docs/en/amazon-bedrock) has the model IDs, the permissions that your AWS account needs, and how to set a model for each of `opus`, `sonnet` and `haiku`.

### API keys and other providers

Forward the provider's variables in `remoteEnv` in the same way, for example `ANTHROPIC_API_KEY`, and [allow the provider's host](network.md).
Anthropic's own API is allowed already.

### Set a variable on your machine

For the current shell only:

| Shell       | Command                                          |
| ----------- | ------------------------------------------------ |
| bash or zsh | `export WEKA_CLAUDE_CODE_OAUTH_TOKEN="<token>"`  |
| fish        | `set -gx WEKA_CLAUDE_CODE_OAUTH_TOKEN "<token>"` |
| PowerShell  | `$env:WEKA_CLAUDE_CODE_OAUTH_TOKEN = "<token>"`  |

To keep it in bash, zsh or fish, put the command in your shell's profile.
On Windows, set it for your user, and then open a new terminal:

```powershell
[Environment]::SetEnvironmentVariable("WEKA_CLAUDE_CODE_OAUTH_TOKEN", "<token>", "User")
```

Both keep the value as plain text on your machine.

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
  The [Bedrock settings](#amazon-bedrock) in `env` are copied.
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
  `weka up`, `weka shell` and `weka code` run it, and so does a harness that starts the container.
  Only run them in repositories that you trust.
