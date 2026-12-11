# Policy reference

The policy file is YAML (`.strspc/pr-approval.yml` by default). Editors can validate it against
[`schema/pr-approval.v1.json`](../schema/pr-approval.v1.json); the action validates it itself and,
when it is invalid, takes no action and fails the job (POLICY-004).

```yaml
version: 1                       # required
realm: <source>                  # required when the file declares policies
extends: [<source>, ...]         # at most 5
policies:
  - id: release                  # unique, lower-case
    kind: release                # promotion | release | sync-back | pin | template-sync | custom
    rules: [APPROVE-006]         # realm rule IDs this policy enforces (at least one of its own realm)
    description: free text
    match: {...}                 # which PRs this policy is for
    require: {...}               # extra conditions (tightening only)
    options: {...}               # kind-specific
    approve: true                # false = matched, but take no action (blocks later policies)
    merge: { enabled: false, method: merge }
```

## Sources

`github://Owner/repo@<ref>/path` or a path relative to the file that names it (same repository, same
ref). `<ref>` must be a **tag or a full commit SHA**; a branch is refused (POLICY-002). Chains deeper
than 3 or with a cycle are refused (POLICY-003).

## Realm and rule IDs

Each policy cites the prose rules it enforces. At load time every cited ID must exist, not withdrawn,
in the realm its own file names (`<realm>/<ENTITY>.json`). Reviews, logs and the `reason` output quote
them (POLICY-007). The realm is the human-readable contract; the policy is its executable form.

An ID may carry a realm prefix, such as `dev.steerspec.core:RUL-004`, to cite a rule of a realm the
file's realm depends on. The prefix is looked up in the realm's manifest (`<realm>/realm.json`): its
own `realm.id` resolves in the realm itself, and a `dependencies[].realm_id` resolves at that
dependency's `source`, which must pin a tag or a full commit SHA. Only direct dependencies count. A
prefix the manifest does not declare refuses the policy; it is never looked up in the file's own
realm (POLICY-009). Each policy still cites at least one rule of its own realm (POLICY-005).

```yaml
rules: [APPROVE-005, dev.steerspec.core:RUL-004]
```

## Order

The root file's policies come first, in file order; a root policy with the `id` of an inherited one
replaces it. Inherited policies follow, in `extends` order. The first policy whose `match` the PR
satisfies applies (POLICY-006). A PR no policy matches is left alone, except that an approval this
action gave it earlier is withdrawn (POLICY-008).

## match

| Key | Meaning |
|---|---|
| `base`, `head` | glob or list of globs on the branch names (`*` stops at `/`, `**` does not) |
| `authors` | logins, exact (`steerspec-sync[bot]`) |
| `title` | Unicode regular expression, at most 200 characters |
| `labels` | every label must be present |

A key the policy leaves out takes the kind's default (below).

## require

Conditions on top of the kind's own checks. They can only refuse (APPROVE-010).

| Key | Refuses when |
|---|---|
| `checks` | a named check has not run on the head or did not succeed |
| `paths` | a changed file matches none of the globs |
| `forbid-paths` | a changed file matches one of the globs |
| `max-files`, `max-additions`, `max-deletions` | the diff is larger |
| `no-labels` | the PR carries one of the labels |
| `copilot-review: clean` | Copilot has not reviewed the head yet (APPROVE-013). Whether that review is clean is the Copilot veto's call, which applies to every policy ([how-it-works.md](how-it-works.md#copilots-review-as-a-veto)) |

## Kinds

Every kind first passes the universal guards: same-repository head, not draft, not authored by the
approving account, every check on the head green (APPROVE-001..004). The action only ever withdraws
approvals it gave itself (they carry a marker with the base they were given for), so a retargeted PR
loses its approval and another tool approving as the same account is never touched.

| Kind | Default match | Options | Proves (realm rule) |
|---|---|---|---|
| `promotion` | head `develop`, base `main` | `trusted-mergers` | head is the branch tip; title `chore:` and not breaking; every commit came from a merged PR into the head branch with a standing approval of its final head by someone with push access, or merged by a trusted merger (APPROVE-005) |
| `release` | head `release-please--branches--*`, author = `options.author` | `author` (required), `source` | head is the tip; the author wrote the PR and every commit (verified, web-flow); every file is owned by release-please as configured at the base; `source` holds nothing the changelog would show (APPROVE-006). Re-checked before a merge (MERGE-005) |
| `sync-back` | head `chore/sync-release-*`, base `develop`, author | `author` (required), `release-branch` (default `main`) | every commit by the author; every file release-please-owned and identical to the release branch (APPROVE-007) |
| `pin` | head `chore/core-*`, author | `author` (required), `files` (narrows) | files within `rules/realm.json`, `.strspc/config.yaml`, `rules/_schema/**`; no newer pin PR open (APPROVE-008) |
| `template-sync` | head `steerspec-sync/*/*`, author, label | `author` (required), `label` (default `steerspec-sync`), `paths` (narrows) | label present; no newer PR for the same template open (APPROVE-009) |
| `custom` | — (must set `match.base` and `match.authors`) | — | every commit is a verified commit by one of `match.authors`; needs `require.paths` or `require.max-files` (a check name alone bounds nothing: a PR that adds a workflow can post any check) |

### Trusted mergers

A promotion's proof rests on the PRs that put its commits on `develop`. A PR merged through a
ruleset bypass, with no approval, would refuse every promotion that carries it. When the people who
can bypass do so deliberately (they read Copilot's review and merge anyway), name them:

```yaml
- id: promotion
  kind: promotion
  rules: [APPROVE-005]
  options:
    trusted-mergers: [your-login]
```

A develop PR without a standing approval then counts when one of these accounts merged it (logins
compare without case), the account's own merge of the head it saw. So it does not count when anyone's
change request still stood at the merge (dismiss it first, on the record), or when auto-merge (any
method) or a merge queue was ever used on the PR: they credit whoever enabled or queued it, though
commits may land after. Any other merger, such as a workflow's `github-actions`, still refuses the
promotion, and the reason names who merged it. The approval names every PR that relied on a
trusted merger, so the review on the promotion shows what was vouched for and by which rule. This
widens what a promotion approval proves, from "every change was approved" to "every change was
approved or signed off by a named account": list only accounts that can bypass review on purpose.

## merge

Off unless `enabled: true` (MERGE-001). See [merging.md](merging.md).
