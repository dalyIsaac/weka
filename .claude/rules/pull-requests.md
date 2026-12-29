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
- Never add "Generated with Claude Code" or `Co-Authored-By` lines, in commits, PRs, issues or comments.

```text
The README banner is now an animated GIF of the kea landing on a branch.

The wings also bend at the elbow on the upstroke.

Closes #<number>.
```

## Review threads

Never resolve a review thread on GitHub, even once you've addressed it.
Leave resolving to the reviewer.
Do reply to each comment you deal with.

## Test plan

As soon as a PR is open, post a test plan, unasked, as a comment with a Markdown checklist (`- [ ]`).
It is for the reviewer, so never tick it.

- Focus on local testing: what to run and check on your own machine.
- Start with the setup, such as checking out the branch and [running your local Weka](../../CONTRIBUTING.md#run-your-local-weka).
- Cover automated and manual checks that the change works.
- Run what you can first, and say why anything can't be run.
- Give each item's reproduction steps, preferably shell commands in code blocks rather than English, with expected output.
- For a fix, include steps which fail without it and pass with it.

When the PR changes, such as after a push, update the plan to match.

- Edit the comment, rather than posting a new one.
- Untick only affected items, keeping the reviewer's other ticks.
