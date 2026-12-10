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
#                      caller needs to mint the App token merges use
#   --force            go past a check that only gates (no dry-run decision seen
#                      before live; pr-approval still in dry-run before exclude)
#   --target BRANCH    the promotion/release base (default main)
#   --heads GLOBS      exclude: the heads strspc-pr-review skips
#   --bases GLOBS      exclude: the bases strspc-pr-review skips (default: unset)
#   --from FILE        rollback: a backup this script wrote
#   --runs N           how many recent pr-approval runs to read (default 15)
#   --pr-review-workflow PATH   strspc-pr-review's caller (default .github/workflows/auto-approve.yml)
#   --backup-dir DIR   default ${XDG_STATE_HOME:-~/.local/state}/strspc-pr-approval/rollout
#
# Values resolve as GitHub does: a repository variable overrides an organization
# variable of the same name. The script writes repository variables only. Before
# writing it saves the repository's STRSPC_PR_APPROVAL_* and
# STRSPC_PR_AUTO_APPROVE_* variables to a new file in the backup directory;
# `rollback --from` that file puts them back. Running a stage again is harmless.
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
FROM="" RUNS=15 REVIEW_WORKFLOW=.github/workflows/auto-approve.yml BACKUP_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/strspc-pr-approval/rollout"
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
  # Fails for a repository outside an organization; then there are none.
  if out=$(ghr api --paginate "repos/$REPO/actions/organization-variables?per_page=30" 2>/dev/null); then
    ORG_VARS=$(vars_map <<<"$out")
  else
    ORG_VARS='{}'
  fi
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
file_at() { # repo, path, ref
  ghr api -H 'Accept: application/vnd.github.raw' "repos/$1/contents/$2?ref=$3" 2>/dev/null
}

# 0 visible to the repository, 1 not, 2 could not tell (no admin on secrets).
secret_visible() {
  local repo_list org_list known=false
  if repo_list=$(ghr api "repos/$REPO/actions/secrets?per_page=100" 2>/dev/null); then
    known=true
    jq -e --arg n "$1" 'any(.secrets[]; .name == $n)' <<<"$repo_list" >/dev/null && return 0
  fi
  if org_list=$(ghr api "repos/$REPO/actions/organization-secrets?per_page=100" 2>/dev/null); then
    jq -e --arg n "$1" 'any(.secrets[]; .name == $n)' <<<"$org_list" >/dev/null && return 0
  else
    known=false
  fi
  $known && return 1
  return 2
}

# The ref of the first `uses: <action>@<ref>` in a workflow's text.
uses_ref() { # text, action
  grep -oE "uses:[[:space:]]*$2@[^[:space:]#]+" <<<"$1" | head -1 | sed 's/.*@//'
}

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
  DEFAULT_CALLER=$(file_at "$REPO" "$CALLER" "$DEFAULT_BRANCH") || DEFAULT_CALLER=""
  REVIEW_CALLER=$(file_at "$REPO" "$REVIEW_WORKFLOW" "$DEFAULT_BRANCH") || REVIEW_CALLER=""
}

check_caller() {
  if [[ -z "$DEFAULT_CALLER" ]]; then
    block "$CALLER is not on $DEFAULT_BRANCH: add the caller (templates/pr-approval.yml) first"
    return
  fi
  grep -q "vars\.${PA}DRY_RUN" <<<"$DEFAULT_CALLER" ||
    block "$CALLER on $DEFAULT_BRANCH does not pass vars.${PA}DRY_RUN; regenerate it from templates/pr-approval.yml"
  [[ -n "$(evar "${PA}BOT_LOGIN")" ]] ||
    block "${PA}BOT_LOGIN is not set for $REPO (repository or organization)"
  local rc=0
  secret_visible PR_APPROVAL_BOT_TOKEN || rc=$?
  case $rc in
    1) block "secret PR_APPROVAL_BOT_TOKEN is not visible to $REPO" ;;
    2) note "could not list $REPO's secrets; check that PR_APPROVAL_BOT_TOKEN reaches it" ;;
  esac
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

check_policies() { # severity: block|note
  local t
  for t in $(targets) "$DEFAULT_BRANCH"; do
    file_at "$REPO" "$POLICY" "$t" >/dev/null && continue
    if [[ "$t" == "$DEFAULT_BRANCH" ]]; then
      note "$POLICY is not on $t: bot PRs into $t match no policy"
    else
      "$1" "$POLICY is not on $t: PRs into $t match no policy (merge the first promotion carrying it by hand)"
    fi
  done
}

# "pr=N decision=D reason=…" of the last --runs successful pr-approval runs that a
# PR event started (an hourly sweep with no open PR decides nothing), minus skips.
recent_decisions() {
  local ids id
  ids=$(ghr run list -R "$REPO" --workflow pr-approval.yml --limit 300 --json databaseId,conclusion,event 2>/dev/null |
    jq -r --argjson n "$RUNS" \
      '[.[] | select(.conclusion == "success" and .event != "schedule")][:$n][] | .databaseId') || return 0
  for id in $ids; do
    ghr run view "$id" -R "$REPO" --log 2>/dev/null |
      grep -oE 'pr-approval pr=[0-9]+ decision=[a-z-]+.*' | grep -v 'decision=skip' | cut -c1-160 || true
  done | sed 's/^pr-approval //' | sort -u
}

plan_dry_run() {
  check_caller
  check_policies note
  want_set "${PA}DRY_RUN" true
}

plan_live() {
  check_caller
  check_policies block
  if [[ "$(evar "${PA}DRY_RUN")" == "true" ]] && [[ -z "$(recent_decisions | grep 'decision=dry-run' || true)" ]]; then
    gate "no 'decision=dry-run' in the last $RUNS pr-approval runs started by a PR event: nothing shows what pr-approval would do yet"
  fi

  # pr-approval: dry-run off. An organization 'true' needs a repository 'false'.
  if [[ "$(ovar "${PA}DRY_RUN")" == "true" ]]; then
    want_set "${PA}DRY_RUN" false
  else
    want_unset "${PA}DRY_RUN"
  fi

  if $MERGE; then
    grep -q "vars\.${PA}MERGE" <<<"$DEFAULT_CALLER" ||
      block "$CALLER does not read vars.${PA}MERGE, so --merge would mint no App token"
    local s rc
    for s in STEERSPEC_APP_ID STEERSPEC_PRIVATE_KEY; do
      rc=0; secret_visible "$s" || rc=$?
      case $rc in
        1) block "secret $s is not visible to $REPO (needed with --merge)" ;;
        2) note "could not list $REPO's secrets; check that $s reaches it" ;;
      esac
    done
    want_set "${PA}MERGE" true
  elif [[ "$(evar "${PA}MERGE")" != "true" ]]; then
    note "${PA}MERGE is not 'true': a policy with merge enabled will approve but not merge (pass --merge)"
  fi

  # strspc-pr-review: keep it off PRs into the targets. Its base-branch falls back to
  # 'main', so it is rewritten without the targets, never deleted.
  local cur remaining t covered=true
  cur=$(evar "${PR}BASE_BRANCH"); cur="${cur:-main}"
  for t in $(targets); do
    grep -qxF "$t" < <(split_csv "$(evar "${PR}EXCLUDE_BASES")") || covered=false
  done
  remaining=$(split_csv "$cur" | grep -vxF -f <(targets) | paste -sd, - || true)
  if $covered; then
    : # exclude-bases already keeps pr-review off every target
  elif [[ -z "$remaining" ]]; then
    block "strspc-pr-review's base-branch is '$cur'; without $(targets | paste -sd, -) it would be empty and fall back to 'main'. Set ${PR}EXCLUDE_BASES instead (exclude --bases, needs a strspc-pr-review with exclude-bases)"
  elif [[ "$remaining" != "$cur" ]]; then
    want_set "${PR}BASE_BRANCH" "$remaining"
  fi

  local v
  for v in PROMOTION_BRANCHES RELEASE_BRANCHES RELEASE_AUTHOR; do
    want_unset "${PR}$v"
    [[ -n "$(ovar "${PR}$v")" ]] && note "${PR}$v is also set for the organization; change it there"
  done
  return 0
}

plan_exclude() {
  if [[ -z "$REVIEW_CALLER" ]]; then
    block "$REVIEW_WORKFLOW (strspc-pr-review's caller) is not on $DEFAULT_BRANCH"
  else
    grep -q "vars\.${PR}EXCLUDE_HEADS" <<<"$REVIEW_CALLER" ||
      block "$REVIEW_WORKFLOW does not pass vars.${PR}EXCLUDE_HEADS; regenerate it from strspc-pr-review's template"
    local ref action
    ref=$(uses_ref "$REVIEW_CALLER" "$PR_REVIEW_REPO")
    if [[ -z "$ref" ]]; then
      block "$REVIEW_WORKFLOW does not use $PR_REVIEW_REPO"
    else
      action=$(file_at "$PR_REVIEW_REPO" action.yml "$ref") || action=""
      grep -qE '^  exclude-heads:' <<<"$action" ||
        block "$PR_REVIEW_REPO@$ref has no exclude-heads input; move the caller to a release that has it"
    fi
  fi
  [[ "$(evar "${PA}DRY_RUN")" == "true" ]] &&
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
  elif [[ "$(evar "${PA}DRY_RUN")" == "true" ]]; then stage="dry-run"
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

apply_ops() {
  local op kind name value
  for op in "${OPS[@]}"; do
    IFS=$'\t' read -r kind name value <<<"$op"
    if [[ "$kind" == set ]]; then
      ghr variable set "$name" -R "$REPO" --body "$value" >/dev/null
    else
      ghr variable delete "$name" -R "$REPO" >/dev/null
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
