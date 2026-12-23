#!/usr/bin/env node
// A custom CLI, for completion.test.mts. Only its completion runs.
import { runCli } from "@dalyisaac/weka/common";

const run = () => {};
const targets = ["production", "staging"];

await runCli({
  name: "kaka",
  commands: [
    {
      name: "start",
      summary: "Start the application",
      flags: { "--watch": "Restart it when a file changes" },
      passthrough: true,
      run,
    },
    { name: "test:unit", summary: "Run the unit tests", run },
    {
      name: "deploy",
      summary: "Deploy it",
      args: [{ name: "target", choices: targets }],
      valueFlags: {
        "--region": {
          value: "<region>",
          summary: "Where to",
          choices: ["eu-west", "us-east"],
        },
      },
      run,
    },
  ],
});
