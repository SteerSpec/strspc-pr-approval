// SPDX-License-Identifier: Apache-2.0
// Unit tests for kind: promotion. Ported from strspc-pr-review's
// promotion.test.js; the cases that went through decide.js there call
// evaluate() directly here, with a ctx built the way decide.js builds it.
// Run with: node --test scripts/pr-approval/kinds/promotion.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { compareHead } = require('../util.js');
const promotion = require('./promotion.js');

const {
  promotionTitleBlocker,
  hasStandingApproval,
  checkProvenance,
  MAX_LISTED_COMMITS,
} = promotion;

const HEAD = 'cafe0002';
const MERGED_AT = '2026-10-01T11:00:00Z';
const source = (number, overrides = {}) => ({
  number, merged_at: MERGED_AT, head: { sha: `h${number}` }, base: { ref: 'develop' }, ...overrides,
});
// A source PR's review, in the shape SOURCE_REVIEWS_QUERY returns.
const approval = (number, overrides = {}) => ({
  id: `r${number}`,
  state: 'APPROVED',
  submittedAt: '2026-10-01T10:00:00Z',
  authorCanPushToRepository: true,
  author: { login: 'someone' },
  commit: { oid: `h${number}` },
  ...overrides,
});

// A repo with commits c1 (from PR 11) and HEAD (from PR 12) on develop, both
// approved. Each test overrides the one fact it is about.
function makeRepo({
  commits = [{ sha: 'cafe0001' }, { sha: HEAD }],
  associated = { cafe0001: [source(11)], [HEAD]: [source(12)] },
  reviews = { 11: [approval(11)], 12: [approval(12)] },
  truncated = [],
  mergedBy = {},
  autoMerged = [],
  dismissals = {},
} = {}) {
  const calls = { listCommits: 0, sourceReviews: 0, compare: 0 };
  const github = {
    paginate: async (fn, params) => (await fn(params)).data,
    graphql: async (query, { number }) => {
      assert.match(query, /authorCanPushToRepository/);
      assert.match(query, /mergedBy \{ login \}/);
      for (const t of ['AUTO_MERGE_ENABLED_EVENT', 'AUTO_SQUASH_ENABLED_EVENT', 'AUTO_REBASE_ENABLED_EVENT', 'ADDED_TO_MERGE_QUEUE_EVENT']) {
        assert.ok(query.includes(t), t);
      }
      calls.sourceReviews += 1;
      const page = { nodes: reviews[number] || [], pageInfo: { hasNextPage: truncated.includes(number) } };
      const merger = number in mergedBy ? mergedBy[number] : 'merger';
      const autoMerge = { totalCount: 15, filteredCount: autoMerged.includes(number) ? 1 : 0 };
      const dismissed = { nodes: dismissals[number] || [], pageInfo: { hasNextPage: false } };
      return {
        repository: { pullRequest: { mergedBy: merger && { login: merger }, autoMerge, dismissals: dismissed, reviews: page } },
      };
    },
    rest: {
      repos: {
        listPullRequestsAssociatedWithCommit: async ({ commit_sha }) => ({ data: associated[commit_sha] || [] }),
        compareCommitsWithBasehead: async () => {
          calls.compare += 1;
          return { data: { files: [], merge_base_commit: { sha: 'mb' } } };
        },
      },
      pulls: {
        listCommits: async () => {
          calls.listCommits += 1;
          return { data: commits };
        },
      },
    },
  };
  return { github, calls };
}

function promotionPr(overrides = {}) {
  return {
    number: 171,
    draft: false,
    title: 'chore: promote develop to main',
    user: { login: 'someone' },
    head: { ref: 'develop', sha: HEAD },
    base: { ref: 'main' },
    ...overrides,
  };
}

// The ctx decide.js hands a kind, with the same memoised compare().
function makeCtx({ repo = makeRepo(), pr = promotionPr(), options = {} } = {}) {
  const owner = 'acme';
  const name = 'widgets';
  let compared = null;
  const compare = async () => {
    if (!compared) {
      compared = await compareHead({ github: repo.github, owner, repo: name, baseRef: pr.base.ref, headSha: pr.head.sha });
    }
    return compared;
  };
  return {
    github: repo.github, owner, repo: name, pr, policy: { id: 'p', kind: 'promotion', options }, options,
    compare, checkRuns: [], core: { info() {}, warning() {} }, botLogin: 'approver-bot',
  };
}

// -- Kind contract ---------------------------------------------------------

test('kind: name and requiresTip', () => {
  assert.equal(promotion.name, 'promotion');
  assert.equal(promotion.requiresTip, true);
  assert.equal(typeof promotion.evaluate, 'function');
});

test('defaultMatch: develop into main', () => {
  assert.deepEqual(promotion.defaultMatch({}), { head: 'develop', base: 'main' });
});

test('validateOptions: only trusted-mergers, as a non-empty list of logins', () => {
  assert.deepEqual(promotion.validateOptions({}), []);
  assert.deepEqual(promotion.validateOptions({ 'trusted-mergers': ['owner', 'Some-One2', 'steerspec-sync[bot]'] }), []);
  assert.deepEqual(promotion.validateOptions({ 'trusted-mergers': ['a'.repeat(39), 'a-b-c'] }), []);
  for (const bad of [[], 'owner', [''], ['  '], [' owner '], ['owner name'], ['-owner'], ['owner-'], ['foo--bar'], ['a'.repeat(40)], [1], null]) {
    assert.deepEqual(promotion.validateOptions({ 'trusted-mergers': bad }), ['trusted-mergers must be a non-empty list of GitHub logins'], JSON.stringify(bad));
  }
  assert.deepEqual(promotion.validateOptions({ provenance: false }), ['unknown option provenance']);
  assert.deepEqual(promotion.validateOptions({ a: 1, b: 2 }), ['unknown option a', 'unknown option b']);
});

// -- Title -----------------------------------------------------------------

test('promotionTitleBlocker: only a plain chore title passes', () => {
  assert.equal(promotionTitleBlocker('chore: promote develop to main'), null);
  assert.equal(promotionTitleBlocker('chore(release): 1.2.0'), null);
  assert.match(promotionTitleBlocker('feat: promote'), /type 'feat'/);
  assert.match(promotionTitleBlocker('fix(api): promote'), /type 'fix'/);
  assert.match(promotionTitleBlocker('chore!: promote'), /breaking/);
  assert.match(promotionTitleBlocker('promote develop'), /not a Conventional Commit/);
  assert.match(promotionTitleBlocker(undefined), /not a Conventional Commit/);
});

// -- Provenance ------------------------------------------------------------

const FACTS = { headSha: 'h1', mergedAt: MERGED_AT };
const standing = (reviews, facts = FACTS) => hasStandingApproval(reviews, facts);
const review = (state, submittedAt = '2026-10-01T10:00:00Z', overrides = {}) =>
  approval(1, { state, submittedAt, ...overrides });

test('hasStandingApproval: a reviewer\'s latest decisive review counts', () => {
  assert.equal(standing([]), false);
  assert.equal(standing([review('COMMENTED')]), false);
  assert.equal(standing([review('APPROVED')]), true);
  assert.equal(standing([review('DISMISSED')]), false);
  assert.equal(standing([review('APPROVED'), review('COMMENTED', '2026-10-01T10:30:00Z')]), true);
  assert.equal(standing([review('APPROVED'), review('DISMISSED', '2026-10-01T10:30:00Z')]), false);
  assert.equal(standing([
    review('CHANGES_REQUESTED', '2026-10-01T10:30:00Z'),
    review('APPROVED'),
  ]), false, 'order comes from submitted_at, not from the list');
  assert.equal(standing([review('APPROVED', '2026-10-01T10:00:00Z', { author: null })]), false);
});

test('hasStandingApproval: an approval must name the commit that merged', () => {
  assert.equal(standing([review('APPROVED', '2026-10-01T10:00:00Z', { commit: { oid: 'older' } })]), false);
  assert.equal(standing([review('APPROVED', '2026-10-01T10:00:00Z', { commit: null })]), false);
});

test('hasStandingApproval: an approval after the merge does not count', () => {
  assert.equal(standing([review('APPROVED', '2026-10-01T11:00:01Z')]), false);
  assert.equal(standing([review('APPROVED', MERGED_AT)]), false, 'a tie cannot be shown to precede the merge');
  assert.equal(standing([review('APPROVED', '2026-10-01T10:00:00Z')], { ...FACTS, mergedAt: undefined }), false);
});

test('hasStandingApproval: no head to compare against proves nothing', () => {
  const noOid = review('APPROVED', '2026-10-01T10:00:00Z', { commit: {} });
  assert.equal(standing([noOid], { ...FACTS, headSha: undefined }), false);
});

test('hasStandingApproval: another reviewer\'s open change request blocks', () => {
  assert.equal(standing([
    review('APPROVED'),
    review('CHANGES_REQUESTED', '2026-10-01T10:30:00Z', { author: { login: 'other' } }),
  ]), false);
});

test('hasStandingApproval: a reviewer who cannot push does not count', () => {
  const noPush = { authorCanPushToRepository: false };
  assert.equal(standing([review('APPROVED', '2026-10-01T10:00:00Z', noPush)]), false);
  assert.equal(standing([
    review('APPROVED', '2026-10-01T10:00:00Z', noPush),
    review('APPROVED', '2026-10-01T10:00:00Z', { author: { login: 'other' } }),
  ]), true);
});

const provenance = (repo) => checkProvenance({
  github: repo.github, owner: 'acme', repo: 'widgets', prNumber: 171, headRef: 'develop', headSha: HEAD,
});

test('checkProvenance: every commit from an approved PR passes', async () => {
  assert.deepEqual(await provenance(makeRepo()), { ok: true, commits: 2, prs: 2, trusted: [] });
});

test('checkProvenance: two commits of one PR read its reviews once', async () => {
  const repo = makeRepo({ associated: { cafe0001: [source(11)], [HEAD]: [source(11)] } });
  assert.deepEqual(await provenance(repo), { ok: true, commits: 2, prs: 1, trusted: [] });
  assert.equal(repo.calls.sourceReviews, 1);
});

test('checkProvenance: more reviews than one page cannot be judged, so it fails', async () => {
  const out = await provenance(makeRepo({ truncated: [12] }));
  assert.match(out.reason, /came from #12, which has no standing approval/);
});

test('checkProvenance: a commit with no PR fails and names the commit', async () => {
  const out = await provenance(makeRepo({ associated: { [HEAD]: [source(12)] } }));
  assert.equal(out.ok, false);
  assert.match(out.reason, /commit cafe0001 has no merged PR into develop/);
});

test('checkProvenance: a PR that is open, or merged elsewhere, does not count', async () => {
  const out = await provenance(makeRepo({
    associated: {
      cafe0001: [source(20, { merged_at: null }), source(21, { base: { ref: 'main' } })],
    },
  }));
  assert.match(out.reason, /commit cafe0001 has no merged PR into develop/);
});

test('checkProvenance: a PR with no approval fails and names both', async () => {
  const out = await provenance(makeRepo({ reviews: { 11: [approval(11)], 12: [] } }));
  assert.equal(out.ok, false);
  assert.match(out.reason, new RegExp(`commit ${HEAD} came from #12, which has no standing approval`));
});

test('checkProvenance: an approval of an earlier commit of the PR fails', async () => {
  const out = await provenance(makeRepo({
    reviews: { 11: [approval(11)], 12: [approval(12, { commit: { oid: 'earlier' } })] },
  }));
  assert.match(out.reason, /came from #12, which has no standing approval/);
});

test('checkProvenance: a missing source head fails rather than matching nothing to nothing', async () => {
  const out = await provenance(makeRepo({
    associated: { cafe0001: [source(11, { head: null })], [HEAD]: [source(12)] },
    reviews: { 11: [approval(11, { commit: null })], 12: [approval(12)] },
  }));
  assert.match(out.reason, /came from #11, which has no standing approval/);
});

test('checkProvenance: every associated merged PR must be approved', async () => {
  const associated = { cafe0001: [source(11), source(13)], [HEAD]: [source(12)] };
  const stacked = await provenance(makeRepo({
    associated, reviews: { 11: [], 12: [approval(12)], 13: [approval(13)] },
  }));
  assert.match(stacked.reason, /commit cafe0001 came from #11/);
  const both = await provenance(makeRepo({
    associated, reviews: { 11: [approval(11)], 12: [approval(12)], 13: [approval(13)] },
  }));
  assert.equal(both.ok, true);
});

test('checkProvenance: a full commit list may be partial, so it fails', async () => {
  const commits = Array.from({ length: MAX_LISTED_COMMITS }, (_, i) => ({ sha: `s${i}` }));
  const out = await provenance(makeRepo({ commits }));
  assert.equal(out.ok, false);
  assert.match(out.reason, /250 commits or more/);
});

test('checkProvenance: a list without the evaluated head fails', async () => {
  const out = await provenance(makeRepo({ commits: [{ sha: 'cafe0001' }] }));
  assert.equal(out.ok, false);
  assert.match(out.reason, /does not include the evaluated head/);
});

// -- evaluate --------------------------------------------------------------

test('evaluate: a passing promotion names its commits and approved PRs', async () => {
  const ctx = makeCtx();
  const out = await promotion.evaluate(ctx);
  assert.deepEqual(out, { ok: true, summary: 'promotion (develop to main, 2 commit(s) from 2 approved PR(s))' });
});

test('evaluate: the summary names the PR\'s own refs', async () => {
  const pr = promotionPr({ head: { ref: 'next', sha: HEAD }, base: { ref: 'stable' } });
  const repo = makeRepo({
    associated: { cafe0001: [source(11, { base: { ref: 'next' } })], [HEAD]: [source(12, { base: { ref: 'next' } })] },
  });
  const out = await promotion.evaluate(makeCtx({ repo, pr }));
  assert.equal(out.summary, 'promotion (next to stable, 2 commit(s) from 2 approved PR(s))');
});

test('evaluate: provenance reads the PR\'s own commits, not the diff', async () => {
  const repo = makeRepo();
  await promotion.evaluate(makeCtx({ repo }));
  assert.equal(repo.calls.compare, 0);
  assert.equal(repo.calls.listCommits, 1);
});

test('evaluate: a feat title is refused before any API call', async () => {
  const repo = makeRepo();
  const out = await promotion.evaluate(makeCtx({ repo, pr: promotionPr({ title: 'feat: promote develop to main' }) }));
  assert.equal(out.ok, false);
  assert.match(out.reason, /title type 'feat' would be counted twice/);
  assert.equal(repo.calls.listCommits, 0);
});

test('evaluate: a breaking chore title is refused', async () => {
  const out = await promotion.evaluate(makeCtx({ pr: promotionPr({ title: 'chore!: promote' }) }));
  assert.equal(out.ok, false);
  assert.match(out.reason, /marked breaking/);
});

test('evaluate: a commit whose PR merged with no standing approval is refused, naming the PR', async () => {
  const repo = makeRepo({ reviews: { 11: [], 12: [approval(12)] } });
  const out = await promotion.evaluate(makeCtx({ repo }));
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'commit cafe0001 came from #11, which has no standing approval');
});

test('evaluate: an approval given after the merge does not launder the PR', async () => {
  const late = approval(11, { submittedAt: '2026-10-01T12:00:00Z' });
  const out = await promotion.evaluate(makeCtx({ repo: makeRepo({ reviews: { 11: [late], 12: [approval(12)] } }) }));
  assert.equal(out.ok, false);
  assert.match(out.reason, /#11, which has no standing approval/);
});

test('evaluate: a commit with no PR is refused', async () => {
  const out = await promotion.evaluate(makeCtx({ repo: makeRepo({ associated: { [HEAD]: [source(12)] } }) }));
  assert.equal(out.ok, false);
  assert.match(out.reason, /commit cafe0001 has no merged PR into develop/);
});

test('evaluate: the bot\'s own approval counts for provenance', async () => {
  const bot = { author: { login: 'approver-bot' } };
  const out = await promotion.evaluate(makeCtx({
    repo: makeRepo({ reviews: { 11: [approval(11, bot)], 12: [approval(12, bot)] } }),
  }));
  assert.equal(out.ok, true, out.reason);
});

test('evaluate: 250 commits or more is refused', async () => {
  const commits = Array.from({ length: 251 }, (_, i) => ({ sha: `s${i}` }));
  const out = await promotion.evaluate(makeCtx({ repo: makeRepo({ commits }) }));
  assert.equal(out.ok, false);
  assert.match(out.reason, /250 commits or more/);
});

test('evaluate: a failed read throws, so decide.js withdraws and reports it', async () => {
  const repo = makeRepo();
  repo.github.rest.pulls.listCommits = async () => {
    throw Object.assign(new Error('boom'), { status: 502 });
  };
  await assert.rejects(promotion.evaluate(makeCtx({ repo })), /boom/);
});

// -- trusted-mergers (0w3) ---------------------------------------------------

const trustedProvenance = (repo, trustedMergers) => checkProvenance({
  github: repo.github, owner: 'acme', repo: 'widgets', prNumber: 171, headRef: 'develop', headSha: HEAD, trustedMergers,
});

test('trusted-mergers: an unapproved PR merged by a listed account passes and is named', async () => {
  const repo = makeRepo({ reviews: { 11: [approval(11)], 12: [] }, mergedBy: { 12: 'Owner' } });
  assert.deepEqual(await trustedProvenance(repo, ['owner']), { ok: true, commits: 2, prs: 1, trusted: [12] });
});

test('trusted-mergers: an unapproved PR merged by anyone else still fails, naming the merger', async () => {
  const repo = makeRepo({ reviews: { 11: [approval(11)], 12: [] }, mergedBy: { 12: 'github-actions' } });
  const out = await trustedProvenance(repo, ['owner']);
  assert.equal(out.ok, false);
  assert.match(out.reason, new RegExp(`commit ${HEAD} came from #12, which has no standing approval and was merged by github-actions, not a trusted merger$`));
});

test('trusted-mergers: an unknown merger does not match', async () => {
  const repo = makeRepo({ reviews: { 11: [approval(11)], 12: [] }, mergedBy: { 12: null } });
  const out = await trustedProvenance(repo, ['owner']);
  assert.match(out.reason, /merged by an unknown account, not a trusted merger$/);
});

test('trusted-mergers: a change request still standing refuses, even from a trusted merger', async () => {
  const repo = makeRepo({
    reviews: { 11: [approval(11)], 12: [approval(12, { state: 'CHANGES_REQUESTED' })] }, mergedBy: { 12: 'owner' },
  });
  const out = await trustedProvenance(repo, ['owner']);
  assert.match(out.reason, /came from #12, which has no standing approval and still had a change request when owner merged it$/);
});

test('trusted-mergers: a PR auto-merge was enabled on gets no credit (filteredCount, not totalCount)', async () => {
  const repo = makeRepo({ reviews: { 11: [approval(11)], 12: [] }, mergedBy: { 12: 'owner' }, autoMerged: [12] });
  const out = await trustedProvenance(repo, ['owner']);
  assert.match(out.reason, /came from #12, which has no standing approval and went through auto-merge or a merge queue, which signs off no particular head$/);
});

test('trusted-mergers: a missing auto-merge count is not proof that auto-merge was off', async () => {
  const repo = makeRepo({ reviews: { 11: [approval(11)], 12: [] }, mergedBy: { 12: 'owner' } });
  const graphql = repo.github.graphql;
  repo.github.graphql = async (...a) => {
    const out = await graphql(...a);
    delete out.repository.pullRequest.autoMerge;
    return out;
  };
  const out = await trustedProvenance(repo, ['owner']);
  assert.match(out.reason, /auto-merge or a merge queue/);
});

test('trusted-mergers: more reviews than one page cannot be judged, so a trusted merge does not stand in', async () => {
  const repo = makeRepo({ reviews: { 11: [approval(11)], 12: [] }, mergedBy: { 12: 'owner' }, truncated: [12] });
  const out = await trustedProvenance(repo, ['owner']);
  assert.match(out.reason, /reviews or dismissals that cannot all be read, so whether changes were requested cannot be told$/);
});

test('trusted-mergers: without the option the reason is unchanged', async () => {
  const repo = makeRepo({ reviews: { 11: [approval(11)], 12: [] }, mergedBy: { 12: 'owner' } });
  const out = await trustedProvenance(repo, []);
  assert.match(out.reason, new RegExp(`came from #12, which has no standing approval$`));
});

test('evaluate: the summary names the PRs a trusted merger vouched for', async () => {
  const repo = makeRepo({ reviews: { 11: [], 12: [] }, mergedBy: { 11: 'owner', 12: 'owner' } });
  const out = await promotion.evaluate(makeCtx({ repo, options: { 'trusted-mergers': ['owner'] } }));
  assert.deepEqual(out, {
    ok: true,
    summary: 'promotion (develop to main, 2 commit(s) from 0 approved PR(s), 2 merged unapproved by a trusted merger: #11, #12)',
  });
});

test('evaluate: more than ten trusted PRs are counted, not all named', async () => {
  const shas = Array.from({ length: 12 }, (_, i) => `c${String(i).padStart(7, '0')}`);
  shas[11] = HEAD;
  const associated = Object.fromEntries(shas.map((sha, i) => [sha, [source(100 + i)]]));
  const mergedBy = Object.fromEntries(shas.map((_, i) => [100 + i, 'owner']));
  const repo = makeRepo({ commits: shas.map((sha) => ({ sha })), associated, reviews: {}, mergedBy });
  const out = await promotion.evaluate(makeCtx({ repo, options: { 'trusted-mergers': ['owner'] } }));
  assert.match(out.summary, /12 merged unapproved by a trusted merger: #100, .*#109 and 2 more\)$/);
});

test('trusted-mergers: a source PR with no head on record gets no credit', async () => {
  const repo = makeRepo({
    associated: { cafe0001: [source(11)], [HEAD]: [source(12, { head: null })] },
    reviews: { 11: [approval(11)], 12: [] }, mergedBy: { 12: 'owner' },
  });
  const out = await trustedProvenance(repo, ['owner']);
  assert.match(out.reason, /came from #12, which has no standing approval and has no head commit on record, so what was merged cannot be told$/);
});

// -- dismissals, replayed at their time ------------------------------------

const dismissedReview = (number, id, overrides = {}) => approval(number, { id, state: 'DISMISSED', ...overrides });
const dismissal = (id, createdAt, previousReviewState) => ({ createdAt, previousReviewState, review: { id } });

test('a change request dismissed after the merge still stood at the merge', async () => {
  const repo = makeRepo({
    reviews: { 11: [approval(11)], 12: [dismissedReview(12, 'cr', { author: { login: 'other' } })] },
    dismissals: { 12: [dismissal('cr', '2026-10-02T00:00:00Z', 'CHANGES_REQUESTED')] },
    mergedBy: { 12: 'owner' },
  });
  const out = await trustedProvenance(repo, ['owner']);
  assert.match(out.reason, /came from #12, which has no standing approval and still had a change request when owner merged it$/);
});

test('a change request dismissed before the merge no longer stands', async () => {
  const repo = makeRepo({
    reviews: { 11: [approval(11)], 12: [dismissedReview(12, 'cr', { author: { login: 'other' } })] },
    dismissals: { 12: [dismissal('cr', '2026-10-01T10:30:00Z', 'CHANGES_REQUESTED')] },
    mergedBy: { 12: 'owner' },
  });
  assert.deepEqual(await trustedProvenance(repo, ['owner']), { ok: true, commits: 2, prs: 1, trusted: [12] });
});

test('an approval dismissed after the merge stood at the merge', async () => {
  const repo = makeRepo({
    reviews: { 11: [approval(11)], 12: [dismissedReview(12, 'ap')] },
    dismissals: { 12: [dismissal('ap', '2026-10-02T00:00:00Z', 'APPROVED')] },
  });
  assert.deepEqual(await provenance(repo), { ok: true, commits: 2, prs: 2, trusted: [] });
});

test('an approval dismissed before the merge does not count', async () => {
  const repo = makeRepo({
    reviews: { 11: [approval(11)], 12: [dismissedReview(12, 'ap')] },
    dismissals: { 12: [dismissal('ap', '2026-10-01T10:30:00Z', 'APPROVED')] },
  });
  assert.match((await provenance(repo)).reason, /came from #12, which has no standing approval$/);
});

test('a dismissal of an older review does not drop the reviewer\'s later one', async () => {
  const later = approval(12, { id: 'new', submittedAt: '2026-10-01T10:40:00Z' });
  const repo = makeRepo({
    reviews: { 11: [approval(11)], 12: [dismissedReview(12, 'old'), later] },
    dismissals: { 12: [dismissal('old', '2026-10-01T10:50:00Z', 'APPROVED')] },
  });
  assert.deepEqual(await provenance(repo), { ok: true, commits: 2, prs: 2, trusted: [] });
});

test('a dismissed review with no dismissal on record cannot be judged', async () => {
  const repo = makeRepo({
    reviews: { 11: [approval(11)], 12: [approval(12), dismissedReview(12, 'lost', { author: { login: 'other' } })] },
    mergedBy: { 12: 'owner' },
  });
  assert.match((await provenance(repo)).reason, /came from #12, which has no standing approval$/);
  assert.match((await trustedProvenance(repo, ['owner'])).reason, /cannot all be read/);
});

test('dismissals past one page, or missing, cannot be judged', async () => {
  const repo = makeRepo({ reviews: { 11: [approval(11)], 12: [approval(12)] }, mergedBy: { 12: 'owner' } });
  const graphql = repo.github.graphql;
  repo.github.graphql = async (...a) => {
    const out = await graphql(...a);
    if (a[1].number === 12) delete out.repository.pullRequest.dismissals;
    return out;
  };
  assert.match((await trustedProvenance(repo, ['owner'])).reason, /cannot all be read/);
});

test('a dismissed review submitted after the merge needs no dismissal on record', async () => {
  const late = dismissedReview(12, 'late', { author: { login: 'other' }, submittedAt: '2026-10-02T00:00:00Z' });
  const repo = makeRepo({ reviews: { 11: [approval(11)], 12: [approval(12), late] } });
  assert.deepEqual(await provenance(repo), { ok: true, commits: 2, prs: 2, trusted: [] });
});

test('a change request from a deleted account still stands; its approval never counts', async () => {
  const ghostCr = approval(12, { id: 'g1', author: null, state: 'CHANGES_REQUESTED' });
  const cr = makeRepo({ reviews: { 11: [approval(11)], 12: [ghostCr] }, mergedBy: { 12: 'owner' } });
  assert.match((await trustedProvenance(cr, ['owner'])).reason, /still had a change request when owner merged it$/);
  const ghostApproval = approval(12, { id: 'g2', author: null });
  const ap = makeRepo({ reviews: { 11: [approval(11)], 12: [ghostApproval] } });
  assert.match((await provenance(ap)).reason, /came from #12, which has no standing approval$/);
});
