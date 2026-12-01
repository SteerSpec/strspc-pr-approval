// SPDX-License-Identifier: Apache-2.0
// kind: promotion. Approving a long-lived branch into another (develop to main)
// without a fresh review, because the code was already reviewed where it first
// merged. Ported from strspc-pr-review's promotion.js.
//
// decide.js keeps everything the kinds share: the guards, the branch-tip check
// (requiresTip), the check gate, the re-reads around the approval and the
// approval itself. This module only answers the questions that are specific to
// a promotion: is the title safe for release-please, and did every commit reach
// the head branch through an approved PR.

const { parseConventionalTitle } = require('../util.js');

// pulls.listCommits stops at 250 commits, so a list that long may be truncated
// and cannot prove anything about the commits it leaves out.
const MAX_LISTED_COMMITS = 250;

// release-please reads a promotion's merge commit, so a title it would show in
// the changelog counts the same changes twice. Allow-listed rather than read
// from a repo's changelog-sections: chore is hidden unless a repo goes out of
// its way, and a promotion needs no other type.
const PROMOTION_TITLE_TYPE = 'chore';

// Why the title stops this promotion, or null. The `!` matters here: a breaking
// marker on the promotion would be counted twice too.
function promotionTitleBlocker(title) {
  const parsed = parseConventionalTitle(title);
  if (!parsed) return `promotion title is not a Conventional Commit; use ${PROMOTION_TITLE_TYPE}:`;
  if (parsed.type !== PROMOTION_TITLE_TYPE) {
    return `promotion title type '${parsed.type}' would be counted twice by release-please; use ${PROMOTION_TITLE_TYPE}:`;
  }
  if (parsed.breaking) return `promotion title is marked breaking, which release-please would count twice; use ${PROMOTION_TITLE_TYPE}:`;
  return null;
}

// GraphQL, not the REST reviews list: authorCanPushToRepository is the access
// that makes an approval count on GitHub. Anyone can post an APPROVED review on a
// public PR, even after it merged, and REST's author_association says what the
// reviewer is rather than what they can do. It reads the access held today, not
// at the merge.
const SOURCE_REVIEWS_QUERY = `query ($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      mergedBy { login }
      reviews(first: 100) {
        pageInfo { hasNextPage }
        nodes {
          state
          submittedAt
          authorCanPushToRepository
          author { login }
          commit { oid }
        }
      }
    }
  }
}`;

// True when the PR had a real approval at the moment it merged: the latest
// decisive review of someone with push access approves the commit that merged,
// and nobody still requested changes. Reviews after the merge are ignored, so an
// approval cannot launder a PR afterwards. A COMMENTED review leaves an approval
// standing, as GitHub does. A bot approval counts: it means that PR passed its
// own gates.
//
// Bound to `headSha` because a repo without dismiss_stale_reviews_on_push keeps
// an approval across later pushes. Replayed over 24 promotions (2026-10-31), see
// checkProvenance: these rules cost nothing beyond the PRs that had no approval
// when they merged. `reviews` are SOURCE_REVIEWS_QUERY nodes.
function hasStandingApproval(reviews, { headSha, mergedAt } = {}) {
  if (!headSha) return false;
  const latest = new Map();
  // Strictly before: timestamps have one-second precision, so a tie cannot be
  // shown to precede the merge.
  const ordered = reviews
    .filter((r) => r.author && Date.parse(r.submittedAt) < Date.parse(mergedAt))
    .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt));
  for (const r of ordered) {
    if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED') latest.set(r.author.login, r);
    if (r.state === 'DISMISSED') latest.delete(r.author.login);
  }
  const standing = [...latest.values()];
  if (standing.some((r) => r.state === 'CHANGES_REQUESTED')) return false;
  return standing.some((r) => r.authorCanPushToRepository && r.commit && r.commit.oid === headSha);
}

// Whether the PR had a standing approval, and who merged it. More reviews than
// one page cannot be judged, so the PR reads as unapproved.
async function sourceVerdict({ github, owner, repo, source }) {
  const data = await github.graphql(SOURCE_REVIEWS_QUERY, { owner, repo, number: source.number });
  const pull = data.repository.pullRequest;
  const mergedBy = (pull.mergedBy && pull.mergedBy.login) || null;
  const { nodes, pageInfo } = pull.reviews;
  if (pageInfo.hasNextPage) return { approved: false, mergedBy };
  const approved = hasStandingApproval(nodes, {
    headSha: source.head && source.head.sha, mergedAt: source.merged_at,
  });
  return { approved, mergedBy };
}

// Proves every commit of the promotion reached headRef through a merged PR with
// a standing approval. That is what stands in for a fresh review here, and it
// is what catches a push that bypassed review. Returns at the first failure.
//
// trustedMergers (options.trusted-mergers) relaxes one thing: a PR without a
// standing approval still counts when one of these accounts merged it. Only
// an account that can bypass the head branch's review rule merges such a PR,
// so the merge is that account's deliberate sign-off; the policy names whose
// sign-off is accepted, and the summary names every PR that relied on it.
// Measured 2026-12-01 over 8 SteerSpec repos: 336 of 968 develop PRs since
// October had no standing approval, and the repo owner merged all but one.
//
// Back-merges need no exemption: replayed over 24 promotions across 6 repos
// (2026-10-31), every commit had a merged PR, merge commits included. 17 pass;
// the other 7 each hold a PR with no standing approval when it merged.
async function checkProvenance({ github, owner, repo, prNumber, headRef, headSha, trustedMergers = [] }) {
  const trusted = new Set(trustedMergers.map((l) => String(l).toLowerCase()));
  const commits = await github.paginate(github.rest.pulls.listCommits, {
    owner, repo, pull_number: prNumber, per_page: 100,
  });
  if (commits.length >= MAX_LISTED_COMMITS) {
    return {
      ok: false,
      reason: `promotion has ${MAX_LISTED_COMMITS} commits or more, so the list may be partial and provenance cannot be proven`,
    };
  }
  // listCommits describes whatever the PR's head is when it is called, and the
  // head re-reads around the approval cannot see a force-push away and back.
  if (!commits.some((c) => c.sha === headSha)) {
    return { ok: false, reason: `commit list does not include the evaluated head ${headSha.slice(0, 8)}` };
  }

  const verdicts = new Map();
  const verdictOf = async (source) => {
    if (!verdicts.has(source.number)) {
      verdicts.set(source.number, await sourceVerdict({ github, owner, repo, source }));
    }
    return verdicts.get(source.number);
  };
  const byTrusted = (v) => Boolean(v.mergedBy) && trusted.has(v.mergedBy.toLowerCase());

  for (const { sha } of commits) {
    const short = sha.slice(0, 8);
    const associated = await github.paginate(github.rest.repos.listPullRequestsAssociatedWithCommit, {
      owner, repo, commit_sha: sha, per_page: 100,
    });
    const merged = associated.filter((p) => p.merged_at && p.base && p.base.ref === headRef);
    if (merged.length === 0) {
      return { ok: false, reason: `commit ${short} has no merged PR into ${headRef}` };
    }
    // Every one, not any: a stacked PR's approval covers its own diff, not the
    // commits it inherited from an unapproved PR merged before it.
    for (const p of merged) {
      const v = await verdictOf(p);
      if (v.approved || byTrusted(v)) continue;
      const by = trusted.size ? ` and was merged by ${v.mergedBy || 'an unknown account'}, not a trusted merger` : '';
      return { ok: false, reason: `commit ${short} came from #${p.number}, which has no standing approval${by}` };
    }
  }
  const all = [...verdicts.entries()];
  return {
    ok: true,
    commits: commits.length,
    prs: all.filter(([, v]) => v.approved).length,
    trusted: all.filter(([, v]) => !v.approved).map(([n]) => n).sort((a, b) => a - b),
  };
}

function defaultMatch() {
  return { head: 'develop', base: 'main' };
}

// options:
//   trusted-mergers  (optional) logins whose merge of a develop PR stands in
//                    for its approval (see checkProvenance). A non-empty list.
// Anything else is refused rather than ignored, so a policy that believes it
// configured something cannot pass silently.
const OPTION_KEYS = ['trusted-mergers'];
function validateOptions(options) {
  const opts = options || {};
  const errors = Object.keys(opts).filter((k) => !OPTION_KEYS.includes(k)).map((k) => `unknown option ${k}`);
  if ('trusted-mergers' in opts) {
    const list = opts['trusted-mergers'];
    if (!Array.isArray(list) || list.length === 0 || !list.every((l) => typeof l === 'string' && l.trim() !== '')) {
      errors.push('trusted-mergers must be a non-empty list of logins');
    }
  }
  return errors;
}

// The PRs that relied on a trusted merger, named in the summary (and so in the
// review body). Capped so the body stays readable.
const MAX_NAMED_PRS = 10;
function trustedNote(numbers) {
  if (!numbers.length) return '';
  const named = numbers.slice(0, MAX_NAMED_PRS).map((n) => `#${n}`).join(', ');
  const more = numbers.length > MAX_NAMED_PRS ? ` and ${numbers.length - MAX_NAMED_PRS} more` : '';
  return `, ${numbers.length} merged unapproved by a trusted merger: ${named}${more}`;
}

// The title first: it costs no API call. Provenance reads every commit of the
// PR and the reviews of every PR they came from. API errors propagate, so
// decide.js withdraws any approval of ours before reporting the failure.
async function evaluate(ctx) {
  const { github, owner, repo, pr } = ctx;
  const blocker = promotionTitleBlocker(pr.title);
  if (blocker) return { ok: false, reason: blocker };
  const head = pr.head.ref;
  const base = pr.base.ref;
  const options = ctx.options || {};
  const proof = await checkProvenance({
    github, owner, repo, prNumber: pr.number, headRef: head, headSha: pr.head.sha,
    trustedMergers: options['trusted-mergers'] || [],
  });
  if (!proof.ok) return { ok: false, reason: proof.reason };
  return {
    ok: true,
    summary: `promotion (${head} to ${base}, ${proof.commits} commit(s) from ${proof.prs} approved PR(s)${trustedNote(proof.trusted)})`,
  };
}

module.exports = {
  name: 'promotion',
  requiresTip: true,
  defaultMatch,
  validateOptions,
  evaluate,
  MAX_LISTED_COMMITS,
  SOURCE_REVIEWS_QUERY,
  promotionTitleBlocker,
  hasStandingApproval,
  checkProvenance,
};
