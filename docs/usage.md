# Usage

Back to the [README](../README.md).

## 1. Accounts and tokens

| What | Why | Where |
|---|---|---|
| Approving account (e.g. a machine user) | Posts the APPROVE review. Must not be the account that opens the PRs: GitHub rejects self-approval | variable `STRSPC_PR_APPROVAL_BOT_LOGIN` |
| Its PAT, `Pull requests: write` | Posting and dismissing approvals, nothing else | secret `PR_APPROVAL_BOT_TOKEN` |
| A GitHub App with `contents: write`, `pull-requests: write` | Merging. Only needed when a policy enables `merge` | secrets `STEERSPEC_APP_ID`, `STEERSPEC_PRIVATE_KEY`, variable `STRSPC_PR_APPROVAL_MERGE=true` |

Reads use the workflow `GITHUB_TOKEN`.

Give the approving account and its secret to this action alone, rather than reusing the account
strspc-pr-review approves with. Its approvals reach the branch releases ship from, so its token
should be readable only by the repositories that run this action (an organization secret's
repository access). To make GitHub itself require that account on `main`, put it in a team, list
the team in `CODEOWNERS`, and require code-owner review in the `main` ruleset only. Sharing one
account still works: the two actions never act on the same PR, and this one withdraws only the
approvals it marked (see [how-it-works.md](how-it-works.md#living-next-to-strspc-pr-review)).

If the App must also be allowed to merge past a ruleset, add it to the ruleset's bypass list *only*
for the merge method that ruleset allows — the action already refuses to merge with any other
(MERGE-004).

## 2. The caller workflow

Copy [`templates/pr-approval.yml`](../templates/pr-approval.yml) to `.github/workflows/pr-approval.yml`
and list every workflow that gates PRs under `workflow_run.workflows`, by its `name:`. That includes
a workflow a ruleset requires, which is not a file in the repository (in SteerSpec, `strspc required`).
A check whose workflow is not listed waits for a later event or the next sweep. Its `schedule:` and `workflow_dispatch:` triggers
start the hourly [sweep](how-it-works.md#the-sweep), the fallback for a PR whose own event never
arrived; delete `schedule:` to keep only the manual run.

The template runs `@v1`. Since the step holds `PR_APPROVAL_BOT_TOKEN`, consider pinning the action to
a release's commit SHA instead (`@<sha> # vX.Y.Z`), so a moved tag cannot change the code that
approves. Then pin `extends:` in the policy to the same release (next section).

## 3. The policy

Create `.strspc/pr-approval.yml` **on every branch PRs target** (it is read from the base branch).
The shortest useful one extends the SteerSpec preset:

```yaml
version: 1
extends:
  - github://SteerSpec/strspc-pr-approval@v1/presets/steerspec.yml
```

`@v1` follows the latest v1 release, like a caller that runs `@v1`. A caller pinned to a release
should extend that release's preset, by the same commit SHA: a preset key the pinned action does not
know makes it reject the whole policy, and a tag can be moved.

```yaml
extends:
  - github://SteerSpec/strspc-pr-approval@<sha>/presets/steerspec.yml # vX.Y.Z
```

To use your organisation's own rules, keep them in a central repository with a realm and a policy,
tag it, and extend that instead:

```yaml
version: 1
extends:
  - github://Acme/engineering-policy@v3/pr-approval.yml
```

Override a policy by redeclaring its `id`:

```yaml
version: 1
realm: github://SteerSpec/strspc-pr-approval@v1/rules
extends:
  - github://SteerSpec/strspc-pr-approval@v1/presets/steerspec.yml
policies:
  - id: release            # replaces the preset's release policy
    kind: release
    rules: [APPROVE-006]
    match: { base: main }
    options: { author: steerspec-sync[bot] }   # no develop branch here, so no `source`
    merge: { enabled: true }
```

Every field is in [policy-reference.md](policy-reference.md).

## 4. Roll out in dry-run

Set `STRSPC_PR_APPROVAL_DRY_RUN=true` first. Each run's summary shows the decision it *would*
have taken, the matching policy and the rule IDs. Then measure against history with
`node scripts/backtest.js --repo Owner/repo --since YYYY-MM-DD` and switch dry-run off.

`scripts/rollout.sh` makes those variable changes, one stage at a time. It prints the plan, and
writes only with `--apply`:

```sh
scripts/rollout.sh Owner/repo status            # caller, policies, variables, recent decisions
scripts/rollout.sh Owner/repo dry-run --apply   # STRSPC_PR_APPROVAL_DRY_RUN=true
scripts/rollout.sh Owner/repo live --merge      # dry-run off, merges on; strspc-pr-review off main
scripts/rollout.sh Owner/repo exclude           # strspc-pr-review skips the bot heads into develop
scripts/rollout.sh Owner/repo rollback --from <backup.json>
```

Each stage checks its preconditions first and refuses when one fails:

- **dry-run**: the caller is on the default branch and passes the dry-run, bot-login and token
  inputs, and the bot login and token reach the repository.
- **live**: the policy is on `main`, and a recent PR-event run acted (`dry-run`, `approved` or
  `merged`) on a PR into each target, which shows the policy there loads and matches. With `--merge`,
  the caller's App-token step (`id: app`) is gated on `STRSPC_PR_APPROVAL_MERGE`, and the App secrets reach
  the repository. strspc-pr-review's caller reads the variable the script changes.
- **exclude**: pr-approval is live, strspc-pr-review's caller passes `exclude-heads` (and
  `exclude-bases` with `--bases`), and its pinned release has those inputs.

A secret it cannot list, or an organization variable it cannot read, counts as a failed check.
Writes go in an order where every state in between is safe: strspc-pr-review's routing first,
dry-run off last. A write that fails puts back itself (it may have landed) and the ones before it. `live` without `--merge`
leaves merging off, even if `STRSPC_PR_APPROVAL_MERGE` was true.

In practice, a repository goes through it in this order:

1. **Set dry-run before the caller lands.** The caller runs from the default branch as soon as it
   merges, and with `STRSPC_PR_APPROVAL_DRY_RUN` unset the action is live there. The `dry-run`
   stage refuses while the caller is not on the default branch, so set the variable directly while
   the PR that adds the caller and policy is still open:
   `gh variable set STRSPC_PR_APPROVAL_DRY_RUN -R Owner/repo --body true`. Once it has merged,
   `dry-run` (without `--apply`) confirms the caller is wired and has nothing left to write.
2. **Merge the first promotion by hand.** The policy reaches `main` with it, so pr-approval skips
   it ("no .strspc/pr-approval.yml on main").
3. **`live`** once a run has logged a decision on a PR into `main`. Every push to a PR adds runs, so
   when the evidence is older than the last 40, pass `--runs 200`.
4. **`exclude`**, which needs strspc-pr-review v1.14.0 or later in the caller.

Once a release PR is due, merge nothing into `develop` until it has merged: a release waits while
`develop` holds a commit `main` does not have ("promote first").

Before writing, it saves the repository's `STRSPC_PR_APPROVAL_*` and `STRSPC_PR_AUTO_APPROVE_*` variables to a new
file under `~/.local/state/strspc-pr-approval/rollout/`; `rollback --from` puts them back. It needs
Bash 4+, `jq`, and `gh` signed in with admin rights on the repository. It writes repository
variables only. An organization variable it cannot override is reported as a note.

## Branch protection

The action approves a PR only when every check on its head is green, and merges only when GitHub
reports the PR `clean`, or `unstable` through nothing but the approvers' own runs (see
[merging.md](merging.md)), so required checks, conversation resolution and stale-review dismissal in
your rulesets keep applying. Turn on "Dismiss stale pull request approvals when new commits are
pushed"; the action also withdraws its own approval of an older head (APPROVE-004).
