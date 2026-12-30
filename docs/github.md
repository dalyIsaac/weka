# GitHub and commit signing

Dev containers use your machine's GitHub login and signing key.
There is nothing to set in `weka.json`.

## GitHub login

1. Install [`gh`](https://cli.github.com) on your machine and run `gh auth login`.
2. Install `gh` in the image that the dev container uses, if you want it there.
   Weka doesn't install it.
3. Run `weka up`.

Weka runs `gh auth token` on your machine and sets `GH_TOKEN` in the container.
In the container, `gh` uses it, and so does git for `https://github.com`.
Git also uses HTTPS for remotes such as `git@github.com:owner/repo.git`, because the container doesn't have your SSH keys.
That starts after `postCreateCommand`.

Without `gh`, Weka uses `GH_TOKEN` or `GITHUB_TOKEN` from your machine's environment.
It only supports github.com, not GitHub Enterprise Server.

`gh` on your machine can refresh its token every few hours, which stops the old one from working.
So git and `gh` in the container ask your machine for the current token each time they need it.
`weka up` puts a script where `gh` is in the container for that, and moves the real one to `gh.weka-real` beside it.
It only finds a `gh` that is on root's `PATH`, so run `weka up` again after you install one.
Other programs that read `GH_TOKEN` themselves keep the old token until you start them again.
If you set `GH_TOKEN` in the container yourself, git and `gh` use yours.
Git asks Weka for the token before it asks other credential helpers, such as VS Code's, which it only uses when Weka has no token to give.
An empty `helper =` in a git config file in the container clears the helpers before it, Weka's included, so git can then ask another helper first.
Only the container's user gets refreshed tokens, so `sudo -E gh` keeps the old one, unless that user is root.
Don't run `gh auth setup-git` in the container, because git then keeps the old token.

If Weka got the token from `gh auth login` on your machine, they also ask when they have no token at all, such as in a VS Code that didn't get one.
That includes a shell where you unset `GH_TOKEN`.
Without a token, a `gh auth login` in the container for `github.com` or a `ghe.com` domain wins: `gh` uses it, and Weka's git helper leaves git to the other helpers.
They also don't ask if the container can't check for that login, because it has no `awk` or can't read `gh`'s `hosts.yml`.

Weka's process on your machine hands out the token.
A token that comes from `GH_TOKEN` or `GITHUB_TOKEN` on your machine isn't refreshed.
After your machine restarts, run `weka up` to start it again.

Logging in works the next time you run a Weka command, without recreating the container.
Run `weka up` after you log in, so that the container can also get refreshed tokens.
VS Code gets the token from its own environment, so programs there that read `GH_TOKEN` themselves only get one if VS Code had it.
Windows' VS Code doesn't get it from WSL.
A token from `GH_TOKEN` or `GITHUB_TOKEN` on your machine, or from the `env` section, only reaches processes that start with it.
So use `weka code` to open VS Code, and close its other windows first if that token has changed.

### Limit what the token can do

`gh auth login` makes a token that can use all your repositories.
To give containers less, make a [fine-grained token](https://github.com/settings/personal-access-tokens) and forward it instead, with the [`env` section](weka-json.md#env):

```jsonc
"env": {
  "GH_TOKEN": { "fromHost": "MY_LIMITED_TOKEN", "lifetime": "session" },
},
```

Weka doesn't forward your login when `weka.json` sets `GH_TOKEN` or `GITHUB_TOKEN`, even if nothing gives them a value.
To forward no token, set `GH_TOKEN` to an empty `value`.

## Commit signing

If git on your machine is set up to sign, git in the container signs in the same way.
It works with SSH, GPG, X.509 and programs such as 1Password's, and needs no setup.

The signing key never enters the container.
Git in the container sends each commit or tag to a Weka process on your machine, which runs your signing program and sends back the signature.
`weka up` starts that process, and it stops when the container does.
`weka shell`, `weka exec`, `weka code` and harnesses start it again if it isn't running.

Weka reads these from your git config:

- `user.name` and `user.email`
- `commit.gpgSign`, `tag.gpgSign` and `tag.forceSignAnnotated`
- `gpg.format`, `user.signingKey`, `gpg.ssh.defaultKeyCommand` and the signing programs

Weka reads the signing programs only from your own config, never from the repository's, because code in the container can change that one.
Run `weka up` after you change the format, your name or your email.
Another key works straight away.
Only the dev container's user can sign.
Git that runs as another user there, such as root, fails to make a signed commit or tag.

The Weka process has no terminal, so your signing program can't ask for a passphrase in one.
Use an agent, or a program that opens a window.

To check signatures in the container, it needs the public keys.
For SSH, that is also `gpg.ssh.allowedSignersFile`.

## Git settings in the container

`weka up` writes these files for git to `/etc/weka/` in the container, not to `~/.gitconfig` or the repository's config:

- `gitconfig-login` has the credential helper for the GitHub login.
  The system config includes it first, so that git asks it before other helpers.
- `gitconfig-defaults` has your name, email, and whether to sign.
  The system config includes it, so your own settings in the container override it.
- `gitconfig` has what signing needs, which overrides your git config files in the container.
  With a GitHub token, it also rewrites SSH remotes to HTTPS, but your own rewrite of the same address wins.
- When your machine signs, `sign`, `sign-relay` and `signing/` send each commit or tag to it.

Weka replaces these config files each time `weka up` runs, so don't edit them.

The `title` and `title-plain` files there aren't for git.
They hold the worktree's name for the [top of the terminal](commands.md#colours-and-title).

## What is protected

- Your signing key and SSH keys stay on your machine.
- The GitHub token isn't in the generated files, or in what `docker inspect` shows.
  While git or `gh` asks for it, it is briefly in a file in the container that only the container's user can read.
- The container can only send the token to [allowed hosts](network.md), but that includes GitHub.
- Weka signs only commits and tags, so a signature can't be used to log in somewhere.

What isn't protected:

- **Code in the container can read the GitHub token**, and can use it after the container is gone, until it expires or you revoke it.
  While the container runs, it can also get each new token.
- **Code in the container can sign any commit or tag as you** while the container runs.
  If your signing program asks you to confirm, as 1Password does, that also applies here.
