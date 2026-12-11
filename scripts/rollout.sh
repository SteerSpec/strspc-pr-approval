#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Moves one repository through the strspc-pr-approval rollout, one stage at a
# time, by editing its Actions variables. Prints the plan; writes only with
# --apply.
#
#   rollout.sh <owner/repo> status
#   rollout.sh <owner/repo> dry-run  [--apply]
#   rollout.sh <owner/repo> live     [--apply] [--merge] [--force]
#   rollout.sh <owner/repo> exclude  [--apply] [--heads GLOBS] [--bases GLOBS] [--force]
#   rollout.sh <owner/repo> rollback --from BACKUP.json [--apply]
#
# Stages:
#   dry-run   pr-approval reports what it would do (STRSPC_PR_APPROVAL_DRY_RUN=true).
#   live      pr-approval approves (and with --merge, merges); strspc-pr-review stops
#             acting on PRs into the promotion target (--target, default main) and
#             drops its deprecated promotion/release variables.
#   exclude   strspc-pr-review also leaves the bot PRs into develop to pr-approval
#             (STRSPC_PR_AUTO_APPROVE_EXCLUDE_HEADS, default the preset's heads).
#   rollback  restores the variables a backup holds.
#
# Options:
#   --apply            make the changes (default: print them)
#   --merge            live: also set STRSPC_PR_APPROVAL_MERGE=true, which the
#                      caller needs to mint the App token merges use; without it,
#                      live sets it false if it reads true
#   --force            go past a check that only gates (no dry-run decision seen
#                      before live; pr-approval still in dry-run before exclude)
#   --target BRANCH    the promotion/release base (default main)
#   --heads GLOBS      exclude: the heads strspc-pr-review skips
#   --bases GLOBS      exclude: the bases strspc-pr-review skips (default: unset)
#   --from FILE        rollback: a backup this script wrote
#   --runs N           how many recent pr-approval runs started by a PR event to read (default 40)
#   --pr-review-workflow PATH   strspc-pr-review's caller (default .github/workflows/auto-approve.yml)
#   --backup-dir DIR   default ${XDG_STATE_HOME:-~/.local/state}/strspc-pr-approval/rollout
#
# Values resolve as GitHub does: a repository variable overrides an organization
# variable of the same name. The script writes repository variables only. Before
# writing it saves the repository's STRSPC_PR_APPROVAL_* and
# STRSPC_PR_AUTO_APPROVE_* variables to a new file in the backup directory;
# `rollback --from` that file puts them back. Running a stage again is harmless.
#
# Exit status: 0 done (or nothing to do), 1 blocked or a failed check, 2 usage,
# 3 a file GitHub would not serve (anything but a 404).
#
# Needs Bash 4+, jq, and gh authenticated as someone who can administer the
# repository's variables. ROLLOUT_GH replaces the gh binary (tests).

set -euo pipefail

if ((BASH_VERSINFO[0] < 4)); then
  printf 'error: Bash 4+ required (you are running %s). On macOS: brew install bash\n' "$BASH_VERSION" >&2
  exit 2
fi

GH="${ROLLOUT_GH:-gh}"
PA=STRSPC_PR_APPROVAL_
PR=STRSPC_PR_AUTO_APPROVE_
CALLER=.github/workflows/pr-approval.yml
POLICY=.strspc/pr-approval.yml
PR_REVIEW_REPO=SteerSpec/strspc-pr-review
# The heads of the preset's bot kinds into develop: sync-back, core-pin, template-sync.
DEFAULT_EXCLUDE_HEADS='chore/sync-release-*,chore/core-*,steerspec-sync/**'
KNOWN_VARS=(
  "${PA}BOT_LOGIN" "${PA}DRY_RUN" "${PA}MERGE" "${PA}ALLOW_NO_CHECKS"
  "${PR}BASE_BRANCH" "${PR}PROMOTION_BRANCHES" "${PR}RELEASE_BRANCHES" "${PR}RELEASE_AUTHOR"
  "${PR}EXCLUDE_HEADS" "${PR}EXCLUDE_BASES"
)

say()  { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '4,13p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

# gh with retries on GitHub's transient failures; a 4xx fails at once.
GH_TRANSIENT_RE='HTTP 5[0-9][0-9]|error connecting to api\.github\.com|i/o timeout|connection reset by peer'
ghr() {
  local attempt=1 rc out err
  out=$(mktemp) err=$(mktemp)
  while true; do
    "$GH" "$@" >"$out" 2>"$err" && rc=0 || rc=$?
    if ((rc == 0 || attempt >= 3)) || ! grep -Eq "$GH_TRANSIENT_RE" "$err"; then
      cat "$out"; cat "$err" >&2; rm -f "$out" "$err"
      return "$rc"
    fi
    sleep $((attempt * ${ROLLOUT_GH_RETRY_DELAY:-5}))
    attempt=$((attempt + 1))
  done
}

# ---- arguments ---------------------------------------------------------------

APPLY=false MERGE=false FORCE=false TARGET=main HEADS="$DEFAULT_EXCLUDE_HEADS" BASES=""
FROM="" RUNS=40 REVIEW_WORKFLOW=.github/workflows/auto-approve.yml BACKUP_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/strspc-pr-approval/rollout"
POS=()
while (($#)); do
  case "$1" in
    --apply) APPLY=true ;;
    --merge) MERGE=true ;;
    --force) FORCE=true ;;
    --target) TARGET="${2:?--target needs a branch}"; shift ;;
    --heads) HEADS="${2:?--heads needs globs}"; shift ;;
    --bases) BASES="${2:?--bases needs globs}"; shift ;;
    --from) FROM="${2:?--from needs a file}"; shift ;;
    --pr-review-workflow) REVIEW_WORKFLOW="${2:?--pr-review-workflow needs a path}"; shift ;;
    --runs) RUNS="${2:?--runs needs a number}"; shift ;;
    --backup-dir) BACKUP_DIR="${2:?--backup-dir needs a directory}"; shift ;;
    -h|--help) usage ;;
    -*) printf 'error: unknown option %s\n' "$1" >&2; usage ;;
    *) POS+=("$1") ;;
  esac
  shift
done
((${#POS[@]} == 2)) || usage
REPO="${POS[0]}" STAGE="${POS[1]}"
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "repository must be owner/name, got '$REPO'"
case "$STAGE" in status|dry-run|live|exclude|rollback) ;; *) usage ;; esac
[[ "$RUNS" =~ ^[0-9]+$ ]] || die "--runs must be a number"
command -v jq >/dev/null || die "jq is required"

# ---- state -------------------------------------------------------------------

REPO_VARS='{}' ORG_VARS='{}' DEFAULT_BRANCH=""

# {name: value} of a variables listing; --paginate prints one object per page.
vars_map() { jq -s 'map(.variables[]) | map({(.name): .value}) | add // {}'; }

load_vars() {
  local out
  out=$(ghr api --paginate "repos/$REPO/actions/variables?per_page=30") ||
    die "cannot list $REPO's variables (needs admin on the repository)"
  REPO_VARS=$(vars_map <<<"$out")
  # A 404 means a repository outside an organization: no organization variables.
  # Any other failure would hide values that override what the plan assumes.
  local err
  err=$(mktemp)
  if out=$(ghr api --paginate "repos/$REPO/actions/organization-variables?per_page=30" 2>"$err"); then
    ORG_VARS=$(vars_map <<<"$out")
  elif grep -q 'HTTP 404' "$err"; then
    ORG_VARS='{}'
  else
    cat "$err" >&2; rm -f "$err"
    die "cannot list the organization variables $REPO sees"
  fi
  rm -f "$err"
}

has()  { jq -e --arg n "$2" 'has($n)' <<<"$1" >/dev/null; }
get()  { jq -r --arg n "$2" '.[$n] // ""' <<<"$1"; }
rvar() { get "$REPO_VARS" "$1"; }
ovar() { get "$ORG_VARS" "$1"; }
# The value a workflow sees: the repository's, else the organization's.
evar() { if has "$REPO_VARS" "$1"; then rvar "$1"; else ovar "$1"; fi; }
source_of() {
  if has "$REPO_VARS" "$1"; then printf repo
  elif has "$ORG_VARS" "$1"; then printf org
  else printf -- -; fi
}

# A file's text at a ref, or exit 1 when it does not exist.
# Any other failure stops the run: an unreadable file is not a missing one. It
# exits 3, which read_into passes on from inside a command substitution.
file_at() { # repo, path, ref
  local out err rc=0
  out=$(mktemp) err=$(mktemp)
  ghr api -H 'Accept: application/vnd.github.raw' "repos/$1/contents/$2?ref=$3" >"$out" 2>"$err" || rc=$?
  if ((rc != 0)) && ! grep -q 'HTTP 404' "$err"; then
    cat "$err" >&2; rm -f "$out" "$err"
    printf 'error: cannot read %s at %s in %s\n' "$2" "$3" "$1" >&2
    exit 3
  fi
  # On an error gh prints the response body ({"message":"Not Found",...}) to
  # stdout: that is not the file.
  ((rc == 0)) && cat "$out"
  rm -f "$out" "$err"
  return "$rc"
}
# file_at into a variable: empty, and status 1, when the file does not exist.
read_into() { # variable, repo, path, ref
  local __out __rc=0
  __out=$(file_at "$2" "$3" "$4") || __rc=$?
  ((__rc <= 1)) || exit "$__rc"
  printf -v "$1" '%s' "$__out"
  return "$__rc"
}

# 0 visible to the repository, 1 not, 2 could not tell (no admin on secrets).
secret_visible() {
  local repo_list org_list known=false
  # --paginate prints one object per page; jq -s reads them all.
  if repo_list=$(ghr api --paginate "repos/$REPO/actions/secrets?per_page=100" 2>/dev/null); then
    known=true
    jq -s -e --arg n "$1" 'any(.[].secrets[]; .name == $n)' <<<"$repo_list" >/dev/null && return 0
  fi
  if org_list=$(ghr api --paginate "repos/$REPO/actions/organization-secrets?per_page=100" 2>/dev/null); then
    jq -s -e --arg n "$1" 'any(.[].secrets[]; .name == $n)' <<<"$org_list" >/dev/null && return 0
  else
    known=false
  fi
  $known && return 1
  return 2
}


# A workflow's text without YAML comments (a '#' at the start or after a space).
strip_comments() { sed -E 's/(^|[[:space:]])#.*$//' <<<"$1"; }
# The step of a workflow that uses an action: from its `- ` line to the next line
# indented no deeper, comments stripped. Empty when no step uses it.
step_of() { # text, action
  strip_comments "$1" | awk -v act="$2" '
    { line[NR] = $0 }
    END {
      for (i = 1; i <= NR; i++)
        if (line[i] ~ ("^[[:space:]]*(-[[:space:]]+)?uses:[[:space:]]*" act "@")) { u = i; break }
      if (!u) exit
      for (s = u; s > 1 && line[s] !~ /^[[:space:]]*-[[:space:]]/; s--) ;
      match(line[s], /^[[:space:]]*/); indent = RLENGTH
      print line[s]
      for (i = s + 1; i <= NR; i++) {
        if (line[i] ~ /^[[:space:]]*$/) continue
        match(line[i], /^[[:space:]]*/)
        if (RLENGTH <= indent) break
        print line[i]
      }
    }'
}
# Whether a step passes exactly `<input>: ${{ <expr> }}`: no fallback after it.
passes() { # step text, input, expr (vars.X / secrets.X / steps.x.outputs.y)
  local expr="${3//./\\.}"
  grep -Eq "^[[:space:]]*$2:[[:space:]]*\\\$\\{\\{[[:space:]]*${expr}[[:space:]]*\\}\\}[[:space:]]*\$" <<<"$1"
}
# Whether a variable's value reads as true to the action (trimmed, any case).
truthy() { [[ "$(tr '[:upper:]' '[:lower:]' <<<"$1" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')" == true ]]; }
# The ref of the first step that runs `uses: <action>@<ref>`, comments stripped.
uses_ref() { # text, action
  grep -E "^[[:space:]]*(-[[:space:]]+)?uses:[[:space:]]*$2@[^[:space:]]+" < <(strip_comments "$1") |
    head -1 | sed -E 's/.*@([^[:space:]]+).*/\1/' || true
}
# Whether an action.yml declares an input.
declares() { grep -Eq "^  $2:" < <(strip_comments "$1"); }

split_csv() { tr ',' '\n' <<<"$1" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' || true; }

# ---- plan --------------------------------------------------------------------

OPS=() BLOCKS=() GATES=() NOTES=()
block() { BLOCKS+=("$*"); }
gate()  { GATES+=("$*"); }
note()  { NOTES+=("$*"); }

want_set() { # name, value
  [[ -n "$2" ]] || die "internal: empty value for $1"
  if has "$REPO_VARS" "$1" && [[ "$(rvar "$1")" == "$2" ]]; then return; fi
  OPS+=("set	$1	$2")
}
want_unset() { # name
  has "$REPO_VARS" "$1" && OPS+=("delete	$1	")
  return 0
}

DEFAULT_CALLER="" REVIEW_CALLER=""

read_callers() {
  read_into DEFAULT_CALLER "$REPO" "$CALLER" "$DEFAULT_BRANCH" || true
  read_into REVIEW_CALLER "$REPO" "$REVIEW_WORKFLOW" "$DEFAULT_BRANCH" || true
}

# A secret the stage needs: missing blocks; not listable blocks too unless the
# severity is note (dry-run writes nothing with it).
need_secret() { # name, severity when undetermined (block|note), why
  local rc=0
  secret_visible "$1" || rc=$?
  case $rc in
    1) block "secret $1 is not visible to $REPO$3" ;;
    2) "$2" "could not list the secrets $REPO sees, so $1 is unverified$3" ;;
  esac
}

check_caller() { # severity for an unverifiable secret
  if [[ -z "$DEFAULT_CALLER" ]]; then
    block "$CALLER is not on $DEFAULT_BRANCH: add the caller (templates/pr-approval.yml) first"
    return
  fi
  local step input expr
  step=$(step_of "$DEFAULT_CALLER" SteerSpec/strspc-pr-approval)
  [[ -n "$step" ]] ||
    block "$CALLER on $DEFAULT_BRANCH has no step that uses SteerSpec/strspc-pr-approval"
  for input in "dry-run vars.${PA}DRY_RUN" "bot-login vars.${PA}BOT_LOGIN" "approve-token secrets.PR_APPROVAL_BOT_TOKEN"; do
    expr="${input#* }"; input="${input%% *}"
    passes "$step" "$input" "$expr" ||
      block "$CALLER on $DEFAULT_BRANCH does not pass $input: \${{ $expr }}; regenerate it from templates/pr-approval.yml"
  done
  [[ -n "$(evar "${PA}BOT_LOGIN")" ]] ||
    block "${PA}BOT_LOGIN is not set for $REPO (repository or organization)"
  need_secret PR_APPROVAL_BOT_TOKEN "$1" ""
}

# strspc-pr-review's caller, when the stage changes what it reads.
# The step must pass the variable, and the release it pins must have the input.
check_review_caller() { # input, variable
  [[ -n "$REVIEW_CALLER" ]] || return 0
  local step ref action
  step=$(step_of "$REVIEW_CALLER" "$PR_REVIEW_REPO")
  if [[ -z "$step" ]]; then
    block "$REVIEW_WORKFLOW has no step that uses $PR_REVIEW_REPO, so changing $2 would do nothing"
    return 0
  fi
  ref=$(uses_ref "$step" "$PR_REVIEW_REPO")
  read_into action "$PR_REVIEW_REPO" action.yml "$ref" || true
  declares "$action" "$1" ||
    block "$PR_REVIEW_REPO@$ref has no $1 input; move the caller to a release that has it"
  passes "$step" "$1" "vars.$2" ||
    block "$REVIEW_WORKFLOW does not pass $1: \${{ vars.$2 }}, so changing $2 would do nothing; regenerate it from strspc-pr-review's template"
}

# Promotion and release targets: --target, plus the bases of pr-review's
# promotion/release pairs (source:target).
targets() {
  {
    printf '%s\n' "$TARGET"
    split_csv "$(evar "${PR}PROMOTION_BRANCHES")" | sed -n 's/.*:\(.*\)/\1/p'
    split_csv "$(evar "${PR}RELEASE_BRANCHES")" | sed -n 's/.*:\(.*\)/\1/p'
  } | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' | sort -u
}

check_policies() { # severity for a target: block|note
  local t
  for t in $(targets); do
    file_at "$REPO" "$POLICY" "$t" >/dev/null ||
      "$1" "$POLICY is not on $t: PRs into $t match no policy (merge the first promotion carrying it by hand)"
  done
  grep -qxF "$DEFAULT_BRANCH" < <(targets) && return 0
  file_at "$REPO" "$POLICY" "$DEFAULT_BRANCH" >/dev/null ||
    note "$POLICY is not on $DEFAULT_BRANCH: bot PRs into $DEFAULT_BRANCH match no policy"
  return 0
}

# "pr=N decision=D reason=…" of the last --runs successful pr-approval runs that a
# PR event started (an hourly sweep with no open PR decides nothing), minus skips.
recent_decisions() {
  local ids dir
  ids=$(ghr run list -R "$REPO" --workflow pr-approval.yml --limit 300 --json databaseId,conclusion,event 2>/dev/null |
    jq -r --argjson n "$RUNS" \
      '[.[] | select(.conclusion == "success" and
        (.event | IN("pull_request_target", "pull_request_review", "check_run", "workflow_run")))][:$n][] | .databaseId') || return 0
  [[ -n "$ids" ]] || return 0
  # Eight logs at a time, each to its own file so the lines do not interleave.
  dir=$(mktemp -d)
  # shellcheck disable=SC2016 # the inner sh expands $0..$3, not this shell
  xargs -P 8 -I{} sh -c '"$0" run view "$1" -R "$2" --log >"$3/$1" 2>/dev/null || true' \
    "$GH" {} "$REPO" "$dir" <<<"$ids"
  cat "$dir"/* 2>/dev/null | grep -oE 'pr-approval pr=[0-9]+ decision=[a-z-]+.*' |
    grep -v 'decision=skip' | cut -c1-160 | sed 's/^pr-approval //' | sort -u || true
  rm -rf "$dir"
}

# The base branches of the PRs that a recent decision acted on (dry-run, approved,
# merged): where a policy is known to load and match.
acting_bases() {
  local n
  for n in $(recent_decisions | sed -nE 's/^pr=([0-9]+) decision=(dry-run|approved|merged) .*/\1/p' | sort -u); do
    ghr api "repos/$REPO/pulls/$n" 2>/dev/null | jq -r '.base.ref // empty' || true
  done | sort -u
}

plan_dry_run() {
  check_caller note
  check_policies note
  want_set "${PA}DRY_RUN" true
}

plan_live() {
  check_caller block
  check_policies block
  # A policy file on a target can still fail to load or match nothing; a decision
  # that acts on a PR into that target is what shows it works.
  local acting t
  acting=$(acting_bases)
  for t in $(targets); do
    grep -qxF "$t" <<<"$acting" ||
      gate "no pr-approval decision that acts on a PR into $t (dry-run, approved or merged) in the last $RUNS runs started by a PR event: nothing shows its policy there loads and matches"
  done

  # pr-approval: dry-run off. An organization 'true' needs a repository 'false'.
  if truthy "$(ovar "${PA}DRY_RUN")"; then
    want_set "${PA}DRY_RUN" false
  else
    want_unset "${PA}DRY_RUN"
  fi

  if $MERGE; then
    local app
    app=$(step_of "$DEFAULT_CALLER" actions/create-github-app-token)
    { grep -Eq "^[[:space:]]*(-[[:space:]]+)?if:[[:space:]]*vars\.${PA}MERGE[[:space:]]*==[[:space:]]*'true'[[:space:]]*\$" <<<"$app" &&
      grep -Eq "^[[:space:]]*(-[[:space:]]+)?id:[[:space:]]*app[[:space:]]*\$" <<<"$app"; } ||
      block "$CALLER has no actions/create-github-app-token step \`id: app\` guarded by \`if: vars.${PA}MERGE == 'true'\`: --merge needs that token, minted only when merging is on"
    passes "$(step_of "$DEFAULT_CALLER" SteerSpec/strspc-pr-approval)" merge-token steps.app.outputs.token ||
      block "$CALLER does not pass merge-token: \${{ steps.app.outputs.token }}"
    local s
    for s in STEERSPEC_APP_ID STEERSPEC_PRIVATE_KEY; do
      need_secret "$s" block " (needed with --merge)"
    done
    want_set "${PA}MERGE" true
  elif truthy "$(evar "${PA}MERGE")"; then
    # Merging is opt-in: without --merge, live leaves it off.
    want_set "${PA}MERGE" false
    note "merges stay off: a policy with merge enabled will approve but not merge (pass --merge)"
  else
    note "merges stay off: a policy with merge enabled will approve but not merge (pass --merge)"
  fi

  # strspc-pr-review: keep it off PRs into the targets. Its base-branch falls back to
  # 'main', so it is rewritten without the targets, never deleted.
  local cur remaining t covered=true
  if [[ -z "$REVIEW_CALLER" ]]; then
    note "no $REVIEW_WORKFLOW on $DEFAULT_BRANCH: strspc-pr-review does not run here"
  fi
  cur=$(evar "${PR}BASE_BRANCH"); cur="${cur:-main}"
  for t in $(targets); do
    grep -qxF "$t" < <(split_csv "$(evar "${PR}EXCLUDE_BASES")") || covered=false
  done
  remaining=$(split_csv "$cur" | grep -vxF -f <(targets) | paste -sd, - || true)
  if $covered; then
    check_review_caller exclude-bases "${PR}EXCLUDE_BASES"
  elif [[ -z "$remaining" ]]; then
    block "strspc-pr-review's base-branch is '$cur'; without $(targets | paste -sd, -) it would be empty and fall back to 'main'. Set ${PR}EXCLUDE_BASES instead (exclude --bases, needs a strspc-pr-review with exclude-bases)"
  else
    check_review_caller base-branch "${PR}BASE_BRANCH"
    [[ "$remaining" == "$cur" ]] || want_set "${PR}BASE_BRANCH" "$remaining"
  fi

  local v
  for v in PROMOTION_BRANCHES RELEASE_BRANCHES RELEASE_AUTHOR; do
    want_unset "${PR}$v"
    [[ -n "$(ovar "${PR}$v")" ]] && note "${PR}$v is also set for the organization; change it there"
  done
  return 0
}

plan_exclude() {
  # The PRs strspc-pr-review stops handling need pr-approval to handle them, with
  # a policy on the branch they go into.
  check_caller block
  file_at "$REPO" "$POLICY" "$DEFAULT_BRANCH" >/dev/null ||
    block "$POLICY is not on $DEFAULT_BRANCH: the excluded bot PRs into it would match no policy"
  local inputs=(exclude-heads) input b
  if [[ -n "$BASES" ]]; then
    inputs+=(exclude-bases)
    # pr-review skips every PR into these bases, so each needs a policy here.
    while IFS= read -r b; do
      if [[ "$b" == *[*?[]* ]]; then
        gate "--bases '$b' is a pattern; the script can only check that exact branches have a policy"
      else
        file_at "$REPO" "$POLICY" "$b" >/dev/null ||
          block "$POLICY is not on $b: PRs into it would be skipped by strspc-pr-review and match no policy"
      fi
    done < <(split_csv "$BASES")
  fi
  if [[ -z "$REVIEW_CALLER" ]]; then
    block "$REVIEW_WORKFLOW (strspc-pr-review's caller) is not on $DEFAULT_BRANCH"
  else
    for input in "${inputs[@]}"; do
      check_review_caller "$input" "${PR}$(tr 'a-z-' 'A-Z_' <<<"$input")"
    done
  fi
  truthy "$(evar "${PA}DRY_RUN")" &&
    gate "pr-approval is still in dry-run: the excluded PRs would get no approval from either action (run live first)"
  want_set "${PR}EXCLUDE_HEADS" "$HEADS"
  [[ -n "$BASES" ]] && want_set "${PR}EXCLUDE_BASES" "$BASES"
  return 0
}

plan_rollback() {
  [[ -n "$FROM" ]] || die "rollback needs --from BACKUP.json"
  [[ -r "$FROM" ]] || die "cannot read $FROM"
  local repo want n
  repo=$(jq -r '.repo // ""' "$FROM")
  [[ "$repo" == "$REPO" ]] || die "$FROM is a backup of '$repo', not $REPO"
  want=$(jq '.variables' "$FROM")
  while IFS= read -r n; do
    has "$want" "$n" || want_unset "$n"
  done < <(managed_names)
  while IFS= read -r n; do
    want_set "$n" "$(get "$want" "$n")"
  done < <(jq -r 'keys[]' <<<"$want")
}

# The repository variables this script manages.
managed_names() { jq -r --arg a "$PA" --arg b "$PR" 'keys[] | select(startswith($a) or startswith($b))' <<<"$REPO_VARS"; }

# ---- status ------------------------------------------------------------------

status() {
  local ref t v stage
  say "$REPO (default branch $DEFAULT_BRANCH)"
  if [[ -n "$DEFAULT_CALLER" ]]; then
    ref=$(uses_ref "$DEFAULT_CALLER" SteerSpec/strspc-pr-approval)
    printf '  %-20s %s\n' "pr-approval caller" "$CALLER @ ${ref:-?}"
  else
    printf '  %-20s %s\n' "pr-approval caller" "none on $DEFAULT_BRANCH"
  fi
  for t in $(targets) "$DEFAULT_BRANCH"; do
    if file_at "$REPO" "$POLICY" "$t" >/dev/null; then printf '  %-20s %s\n' "policy on $t" present
    else printf '  %-20s %s\n' "policy on $t" missing; fi
  done | awk '!seen[$0]++'
  if [[ -n "$REVIEW_CALLER" ]]; then
    ref=$(uses_ref "$REVIEW_CALLER" "$PR_REVIEW_REPO")
    printf '  %-20s %s\n' "pr-review caller" "$REVIEW_WORKFLOW @ ${ref:-?}"
  else
    printf '  %-20s %s\n' "pr-review caller" "none on $DEFAULT_BRANCH"
  fi
  say ""
  say "  variable                                  value                         from"
  for v in "${KNOWN_VARS[@]}"; do
    printf '  %-41s %-29s %s\n' "$v" "$(evar "$v")" "$(source_of "$v")"
  done
  if [[ -z "$DEFAULT_CALLER" ]]; then stage="not started"
  elif truthy "$(evar "${PA}DRY_RUN")"; then stage="dry-run"
  else stage="live"; fi
  [[ "$stage" == live && -n "$(evar "${PR}EXCLUDE_HEADS")" ]] && stage="live + exclude"
  say ""
  say "  stage: $stage"
  if [[ -n "$DEFAULT_CALLER" ]]; then
    say ""
    say "  decisions other than skip, last $RUNS runs started by a PR event:"
    recent_decisions | sed 's/^/    /' | grep . || say "    none"
  fi
}

# ---- apply -------------------------------------------------------------------

backup() {
  local file
  mkdir -p "$BACKUP_DIR"
  file="$BACKUP_DIR/${REPO/\//__}-$(date -u +%Y%m%dT%H%M%SZ)-$$.json"
  jq -n --arg repo "$REPO" --arg at "$(date -u +%FT%TZ)" --argjson vars "$REPO_VARS" \
    --arg a "$PA" --arg b "$PR" \
    '{repo: $repo, taken_at: $at,
      variables: ($vars | with_entries(select((.key | startswith($a)) or (.key | startswith($b)))))}' \
    >"$file"
  say "backup: $file"
}

# Writes go in an order where every state in between is safe: what makes
# pr-approval do less first (dry-run on, merges off), then strspc-pr-review's
# routing, then what makes pr-approval do more, dry-run off last. Until that last
# write pr-approval only reports, so the two never act on the same PR.
op_rank() { # kind, name, value
  case "$2" in
    "${PA}DRY_RUN") if [[ "$1" == set ]] && truthy "$3"; then echo 0; else echo 4; fi ;;
    "${PA}MERGE") if [[ "$1" == set ]] && truthy "$3"; then echo 3; else echo 0; fi ;;
    "${PR}"*) echo 1 ;;
    *) echo 2 ;;
  esac
}
order_ops() {
  local op kind name value sorted=()
  ((${#OPS[@]})) || return 0
  while IFS= read -r op; do sorted+=("${op#*	}"); done < <(
    for op in "${OPS[@]}"; do
      IFS=$'\t' read -r kind name value <<<"$op"
      printf '%s\t%s\n' "$(op_rank "$kind" "$name" "$value")" "$op"
    done | sort -s -t $'\t' -k1,1n)
  OPS=("${sorted[@]}")
}

write_var() { # kind, name, value
  if [[ "$1" == set ]]; then
    ghr variable set "$2" -R "$REPO" --body "$3" >/dev/null
  else
    ghr variable delete "$2" -R "$REPO" >/dev/null
  fi
}

# A failed write puts back, newest first, what it and the writes before it changed:
# a write that times out or gets a 5xx may still have been applied.
undo_ops() { # count of ops to restore, the failed one included
  local i op kind name value err
  warn "restoring the ${1} variable(s) written or attempted"
  for ((i = $1 - 1; i >= 0; i--)); do
    IFS=$'\t' read -r kind name value <<<"${OPS[i]}"
    if has "$REPO_VARS" "$name"; then
      write_var set "$name" "$(rvar "$name")" || warn "could not restore $name; use rollback --from the backup"
    else # it was unset; a 404 means the write never landed
      err=$(write_var delete "$name" 2>&1) || grep -q 'HTTP 404' <<<"$err" ||
        warn "could not delete $name ($err); use rollback --from the backup"
    fi
  done
}

apply_ops() {
  local i op kind name value
  for ((i = 0; i < ${#OPS[@]}; i++)); do
    IFS=$'\t' read -r kind name value <<<"${OPS[i]}"
    if ! write_var "$kind" "$name" "$value"; then
      warn "could not $kind $name"
      undo_ops "$((i + 1))"
      die "stopped; the variables are as they were (backup above)"
    fi
  done
  load_vars
  local bad=0
  for op in "${OPS[@]}"; do
    IFS=$'\t' read -r kind name value <<<"$op"
    if [[ "$kind" == set ]]; then
      [[ "$(rvar "$name")" == "$value" ]] || { warn "$name reads '$(rvar "$name")' after setting it"; bad=1; }
    else
      has "$REPO_VARS" "$name" && { warn "$name is still there after deleting it"; bad=1; }
    fi
  done
  ((bad == 0)) || die "some changes did not stick; rerun, or roll back from the backup"
  say "applied ${#OPS[@]} change(s)."
}

# ---- main --------------------------------------------------------------------

DEFAULT_BRANCH=$(ghr api "repos/$REPO" | jq -r .default_branch) || die "cannot read $REPO"
load_vars
read_callers

if [[ "$STAGE" == status ]]; then
  status
  exit 0
fi

"plan_${STAGE//-/_}"
order_ops

say "$REPO: $STAGE"
for m in "${NOTES[@]}"; do say "  note: $m"; done
for m in "${GATES[@]}"; do say "  check: $m"; done
for m in "${BLOCKS[@]}"; do say "  blocked: $m"; done
if ((${#OPS[@]} == 0)); then
  say "  nothing to change"
else
  for op in "${OPS[@]}"; do
    IFS=$'\t' read -r kind name value <<<"$op"
    was=$(if has "$REPO_VARS" "$name"; then rvar "$name"; else printf '(unset)'; fi)
    if [[ "$kind" == set ]]; then
      say "  set    $name=$value   (now: $was)"
    else
      say "  delete $name   (now: $was)"
    fi
  done
fi

((${#BLOCKS[@]} == 0)) || die "blocked; nothing was changed"
if ((${#GATES[@]})) && ! $FORCE; then
  die "a check failed; fix it, or pass --force to go ahead anyway"
fi
((${#OPS[@]})) || exit 0
if ! $APPLY; then
  say "nothing was changed; pass --apply to make these changes."
  exit 0
fi
backup
apply_ops
