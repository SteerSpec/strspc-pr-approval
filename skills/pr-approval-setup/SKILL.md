---
name: pr-approval-setup
description: Use when adding strspc-pr-approval to a repository — wiring the caller workflow, the approving account and App token, and writing or extending the .strspc/pr-approval.yml policy, including a customer's own central policy and realm.
---

# Setting up strspc-pr-approval

The policy decides; the caller only wires events and tokens. Read `docs/usage.md` for the full
walk-through and `docs/policy-reference.md` for every field.

## 1. Check the repository

```bash
gh api repos/<owner>/<repo> --jq '{default_branch, allow_auto_merge}'
gh api repos/<owner>/<repo>/rules/branches/main --jq '[.[] | select(.type=="pull_request") | .parameters.allowed_merge_methods]'
ls .github/workflows   # every workflow that gates PRs goes under workflow_run.workflows
# ...and every workflow a ruleset requires. The rule names a file, often in another repository;
# this prints each one's workflow name, the value workflow_run.workflows takes. A ruleset can
# cover some branches only: run it for each branch PRs target (develop and main, say).
gh api repos/<owner>/<repo>/rules/branches/<base branch> \
  --jq '.[] | select(.type=="workflows") | .parameters.workflows[]
        | "repositories/\(.repository_id)/contents/\(.path)" + (if .ref then "?ref=\(.ref)" else "" end)' |
  while read -r url; do
    gh api -H 'Accept: application/vnd.github.raw' "$url" |
      sed -n -E -e "/^name:/{s/^name:[[:space:]]*//;s/[[:space:]]*\$//;s/^\"(.*)\"\$/\\1/;s/^'(.*)'\$/\\1/;p;q;}"
  done
```

Note who opens each kind of PR (`gh pr list --state merged --limit 50 --json author,headRefName,title`):
the approving account must differ from every author.

## 2. Caller

Copy `templates/pr-approval.yml` to `.github/workflows/pr-approval.yml`; replace `['CI']` with the
gating workflow names. Pin the action to a release's commit SHA (`@<sha> # vX.Y.Z`) rather than
`@v1`. Keep `schedule:` (the hourly sweep) unless the repo cannot afford the minutes. Variable:
`STRSPC_PR_APPROVAL_BOT_LOGIN`; the rollout script sets `STRSPC_PR_APPROVAL_DRY_RUN` and
`STRSPC_PR_APPROVAL_MERGE`. Secret: `PR_APPROVAL_BOT_TOKEN`; the approving account's token must be
granted the new repository, or approvals fail with 403.

Before the caller PR merges, set `gh variable set STRSPC_PR_APPROVAL_DRY_RUN -R <owner>/<repo> --body true`:
the caller is live as soon as it lands on the default branch, and `scripts/rollout.sh … dry-run`
refuses until the caller is there. After the merge, `scripts/rollout.sh <owner>/<repo> dry-run`
confirms the caller is wired.

## 3. Policy

On **every** branch PRs target (it is read from the base):

```yaml
version: 1
extends:
  - github://SteerSpec/strspc-pr-approval@<sha>/presets/steerspec.yml # vX.Y.Z, the caller's release
```

For a customer's own rules: a central repository holding a realm (`strspc realm init`, rules
written with `strspc rule add`) and a policy file citing its rule IDs, tagged; consumers extend
`github://<Org>/<repo>@<tag>/<path>.yml`. A private central repository needs `policy-token`.

Validate locally before opening the PR:

```bash
node -e "const p=require('<path-to-action>/scripts/pr-approval/policy.js');const k=require('<path-to-action>/scripts/pr-approval/kinds/index.js');const d=p.parseYaml(require('fs').readFileSync('.strspc/pr-approval.yml','utf8'),'policy');console.log(p.validatePolicyFile(d,'policy',k))"
```

## 4. Prove it, then go live

`node scripts/backtest.js --repo <owner>/<repo> --since <date> --policy presets/steerspec.yml` from
a checkout of this action. `--policy` takes a local file, such as the repository's own
`.strspc/pr-approval.yml`; a remote `extends:` in it, and that file's realm, are read from GitHub at
the pinned tag or SHA, and a branch is refused as in the action. Then follow `docs/usage.md` §4:

```bash
scripts/rollout.sh <owner>/<repo> status
# the first promotion carrying the policy to main is merged by hand
scripts/rollout.sh <owner>/<repo> live --apply           # after a dry-run decision into main
scripts/rollout.sh <owner>/<repo> live --merge --apply   # the same, when a policy merges
scripts/rollout.sh <owner>/<repo> exclude --apply          # strspc-pr-review v1.14.0+
```
