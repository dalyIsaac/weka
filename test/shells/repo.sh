#!/bin/sh
# Makes the repository that the tests complete names from, in ~/repo. Each
# argument is a branch to give a worktree. $REMOTE_BRANCH exists only on origin.
set -eu
git config --global user.name test
git config --global user.email test@example.com
git config --global init.defaultBranch main
git init -q ~/repo
cd ~/repo
echo test >README.md
echo '{}' >weka.json
git add -A
git commit -q -m "Initial commit"
git init -q --bare ~/origin.git
git remote add origin ~/origin.git
git push -q origin main "main:refs/heads/$REMOTE_BRANCH"
n=0
for branch in "$@"; do
  n=$((n + 1))
  git worktree add -q -b "$branch" ~/repo.worktrees/$n
done
# A detached worktree goes by its folder name, which can have characters that a
# branch can't. $DETACHED has one name on each line.
printf '%s\n' "$DETACHED" | while IFS= read -r name; do
  git worktree add -q --detach ~/repo.worktrees/"$name"
done
