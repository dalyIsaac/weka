# Custom CLIs

`@dalyisaac/weka/common` helps you write a CLI for your repository, which your team runs inside the dev container.
Use it for the tasks that you would otherwise put in npm scripts, such as starting the application or running the linters.
The CLI can have any name except `weka`.
These examples call it `kaka`.

It runs in the container only.
It can't start or stop containers, because Weka gives the container no server or socket to do that with.

## Set it up

1. Install Weka in the repository, with Node.js 22.18.0 or later in the dev container:

   ```sh
   npm install --save-dev @dalyisaac/weka
   ```

2. Write the CLI, for example in `tools/kaka.mts`.
   Node.js runs TypeScript files directly.

   ```ts
   #!/usr/bin/env node
   import { exec, port, runCli, worktree } from "@dalyisaac/weka/common";

   await runCli({
     name: "kaka",
     commands: [
       {
         name: "start",
         summary: "Start the application",
         flags: { "--watch": "Restart it when a file changes" },
         async run({ flags }) {
           const web = port("web");
           console.log(`${worktree().name}: http://localhost:${web.host}`);
           const watch = flags.includes("--watch") ? ["--watch"] : [];
           await exec("node", [...watch, "src/server.mts"], {
             env: { PORT: String(web.container) },
           });
         },
       },
       {
         name: "lint",
         summary: "Run the linters",
         async run() {
           await exec("oxlint");
           await exec("oxfmt", ["--check", "."]);
         },
       },
     ],
   });
   ```

3. Make it executable, also for people on Windows:

   ```sh
   git add tools/kaka.mts
   git update-index --chmod=+x tools/kaka.mts
   chmod +x tools/kaka.mts
   ```

4. Put it on the container's `PATH`, in the `devcontainer` section of `weka.json`:

   ```jsonc
   "postCreateCommand": "npm ci && sudo ln -sf \"$PWD/tools/kaka.mts\" /usr/local/bin/kaka",
   ```

   Leave out `sudo` if the image doesn't have it and the container's user is root.

Run `weka up`, then `weka shell`, and `kaka lint` works in any folder of the worktree.
From your machine, use `weka exec -- kaka lint`.

## `runCli(cli)`

`runCli` reads the arguments, runs the command and sets the exit code.

| Property   | Required | Meaning                                                 |
| ---------- | -------- | ------------------------------------------------------- |
| `name`     | Yes      | What people type to run it                              |
| `version`  | No       | What `-v` and `--version` print. Without it, they fail. |
| `commands` | Yes      | The [commands](#commands)                               |

Every CLI also gets:

- `-h` and `--help`, for the CLI and for each command;
- [`completion <shell>`](#tab-completion);
- an error with the usage, and exit code 1, for an unknown command, an unknown option, or a missing or extra argument.

### Commands

| Property      | Required | Meaning                                                                         |
| ------------- | -------- | ------------------------------------------------------------------------------- |
| `name`        | Yes      | The command. It can have colons, as in `test:e2e`, but it can't be `completion` |
| `aliases`     | No       | Other names for it                                                              |
| `summary`     | Yes      | What it does, in one line without a full stop                                   |
| `args`        | No       | Its [arguments](#arguments), in order                                           |
| `flags`       | No       | Options without a value, as `{ "--watch": "What it does" }`                     |
| `valueFlags`  | No       | [Options with a value](#options-with-a-value)                                   |
| `passthrough` | No       | Whether it takes more arguments after `--`, to pass on to a program             |
| `run`         | Yes      | The function that runs it                                                       |

`run` gets an object with:

- `args`: the arguments, in order;
- `flags`: the options without a value that were given, such as `["--watch"]`;
- `values`: the options with a value, such as `{ "--env": "test" }`;
- `rest`: everything after `--`.

It can be async.
The exit code is the number it returns, or else 0.

### Arguments

Each of `args` has a `name`, and can have:

- `summary`: what it is;
- `optional`: `true` when it can be left out;
- `many`: `true` when it takes all the arguments that are left, for the last one only;
- `choices`: the only values it can have.

### Options with a value

Each of `valueFlags` has a `value`, which is what help calls it, and a `summary`.
It can also have `choices`.
People can write `--env test` or `--env=test`.

```ts
{
  name: "test",
  summary: "Run the tests",
  args: [{ name: "file", summary: "The files to test", optional: true, many: true }],
  valueFlags: {
    "--env": { value: "<name>", summary: "The environment", choices: ["test", "ci"] },
  },
  passthrough: true,
  async run({ args, values, rest }) {
    await exec("vitest", ["run", ...args, ...rest], {
      env: { APP_ENV: values["--env"] ?? "test" },
    });
  },
}
```

### Errors

Throw a `WekaError` for a problem that the user can fix.
`runCli` prints its message without a stack trace, and exits with 1.
Every function below throws one when it fails.
Any other error is treated as a bug in the CLI, so Node.js prints its stack trace.

## Helpers

### `exec(program, args?, options?)`

Runs a program in the terminal and waits for it.
It works like an npm script:

- It runs in the worktree's root, whatever folder you are in. Set `options.cwd` to change that.
- It finds the programs of installed packages, in `node_modules/.bin`.
- If the program fails, `exec` throws an `ExecError`, so nothing after it runs, and the CLI exits with the program's exit code.

`options.env` adds environment variables, or removes the ones that are `undefined`.

It doesn't use a shell, so arguments need no quotes.
For pipes or variables, run a shell yourself:

```ts
await exec("sh", ["-c", "pg_dump app | gzip > backup.sql.gz"]);
```

To run programs at the same time, use `Promise.all`:

```ts
await Promise.all([exec("vite"), exec("node", ["src/server.mts"])]);
```

When one of them fails, the CLI still waits for the others to end before it exits.

### `worktree(from?)`

Describes the current worktree, or the one that holds the folder `from`:

| Property | Meaning                                                                                                  |
| -------- | -------------------------------------------------------------------------------------------------------- |
| `name`   | What Weka calls it. It [stays the same](commands.md#colours-and-title) when you check out another branch |
| `branch` | The branch that is checked out, or `undefined` without one                                               |
| `path`   | Its root folder in the container                                                                         |
| `colour` | Its [colour](commands.md#colours-and-title), as `{ background, foreground }` in `#rrggbb`                |

### `port(name)`

Gives the [port](weka-json.md#ports) with that name in `weka.json`, as `{ container, host }`.
Listen on `container`, and show people `host`, which works in the browser on their machine.

### `loadConfig(from?)`

Finds and checks `weka.json` as Weka does, and gives `{ file, root, config }`.
It fails when `minimumVersion` is newer than the Weka in `node_modules`.

`parseConfig(text)` checks the text of a `weka.json` and gives the config.

### `slugify(name)`

Turns a name into one that is safe for files and containers, as Weka does for folders.
For example, `slugify(worktree().name)` gives each worktree a name for its own test database.
Two names can give the same slug, such as `a/b` and `a-b`.

## Tab completion

`kaka completion <shell>` prints a script for `bash`, `zsh`, `fish` or `powershell`.
It completes the commands, their options and the `choices`, and file names everywhere else.
The script starts with how to install it.

To install it for everyone in a container with bash, add this to `postCreateCommand`, after the CLI is on the `PATH`:

```sh
echo 'eval "$(kaka completion bash)"' >> ~/.bashrc
```
