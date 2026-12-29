# Pull requests

Keep PRs as small as possible.
Aim for fewer than 500 changed lines (additions plus deletions), including tests.
Generated files, such as lockfiles, don't count.

- Before starting work that won't fit, propose how to split it into PRs that can each be reviewed and merged on their own.
- Keep tests in the same PR as the code they cover.
  Don't leave them out, or defer them, to meet the target.
- If a PR can't reasonably be split, say why in its description.

Every PR must have its own issue, and close it with `Closes #<number>` in its description.

- If there's no issue yet, create one before opening the PR.
- If an issue needs several PRs, give each PR a subtask of that issue.
  The last PR closes the parent issue too.

GitHub uses the PR's title and description as the squash commit's message, so write the description as that message.

- Use plain text, without headings or code blocks.
- End with the `Closes #<number>` line.
- Put notes for reviewers, such as testing and caveats, in a comment on the PR.
- Focus a test plan on local testing: what to run and check by hand on your own machine.
  Include the setup, such as checking out the branch and [running your local Weka](../../CONTRIBUTING.md#run-your-local-weka).
  Leave out what CI already checks.
- Never add "Generated with Claude Code" or `Co-Authored-By` lines, in commits, PRs, issues or comments.

```text
The README banner is now an animated GIF of the kea landing on a branch.

The wings also bend at the elbow on the upstroke.

Closes #<number>.
```
