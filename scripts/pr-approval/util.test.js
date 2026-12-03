// SPDX-License-Identifier: Apache-2.0
const test = require('node:test');
const assert = require('node:assert/strict');
const util = require('./util.js');

test('globToRegExp: * stays within a path segment', () => {
  const re = util.globToRegExp('src/*.js');
  assert.ok(re.test('src/a.js'));
  assert.ok(!re.test('src/sub/a.js'));
});

test('globToRegExp: **/ matches zero or more directories', () => {
  const re = util.globToRegExp('**/package.json');
  assert.ok(re.test('package.json'));
  assert.ok(re.test('a/b/package.json'));
  assert.ok(!re.test('a/package.jsonx'));
});

test('globToRegExp: trailing ** matches everything below', () => {
  const re = util.globToRegExp('rules/_schema/**');
  assert.ok(re.test('rules/_schema/a.json'));
  assert.ok(re.test('rules/_schema/x/y.json'));
  assert.ok(!re.test('rules/a.json'));
});

test('globToRegExp: ? is one non-slash character; regex metacharacters are literal', () => {
  assert.ok(util.globToRegExp('v?.txt').test('v1.txt'));
  assert.ok(!util.globToRegExp('v?.txt').test('v/.txt'));
  assert.ok(!util.globToRegExp('a.b').test('axb'));
  assert.ok(util.globToRegExp('a+(b)').test('a+(b)'));
  assert.ok(util.globToRegExp('release-please--branches--*').test('release-please--branches--main'));
});

test('matchesAnyGlob accepts a string or a list, and nothing matches an empty list', () => {
  assert.ok(util.matchesAnyGlob('main', 'main'));
  assert.ok(util.matchesAnyGlob('release/1.0', ['main', 'release/*']));
  assert.ok(!util.matchesAnyGlob('dev', ['main', 'release/*']));
  assert.ok(!util.matchesAnyGlob('main', undefined));
  assert.ok(!util.matchesAnyGlob('main', []));
});

test('filesMatchPaths: every file must match; an empty or unknown list proves nothing', () => {
  assert.ok(util.filesMatchPaths(['CHANGELOG.md', 'package.json'], ['CHANGELOG.md', 'package.json']));
  assert.ok(!util.filesMatchPaths(['CHANGELOG.md', 'src/x.js'], ['CHANGELOG.md']));
  assert.ok(!util.filesMatchPaths([], ['**']));
  assert.ok(!util.filesMatchPaths(null, ['**']));
  assert.ok(!util.filesMatchPaths(['a'], []));
  assert.ok(util.filesMatchPaths(['a'], 'a'));
});

test('toList normalises undefined, null, scalars and lists', () => {
  assert.deepEqual(util.toList(undefined), []);
  assert.deepEqual(util.toList(null), []);
  assert.deepEqual(util.toList('a'), ['a']);
  assert.deepEqual(util.toList(['a', 'b']), ['a', 'b']);
});

test('parseConventionalTitle', () => {
  assert.deepEqual(util.parseConventionalTitle('chore: promote'), { type: 'chore', breaking: false });
  assert.deepEqual(util.parseConventionalTitle('chore(main): release 1.2.0'), { type: 'chore', breaking: false });
  assert.deepEqual(util.parseConventionalTitle('Fix(scope)!: x'), { type: 'fix', breaking: true });
  assert.deepEqual(util.parseConventionalTitle('feat!: x'), { type: 'feat', breaking: true });
  assert.equal(util.parseConventionalTitle('Promote dev to main'), null);
  assert.equal(util.parseConventionalTitle(''), null);
  assert.equal(util.parseConventionalTitle(undefined), null);
});

test('compareVersions: numeric, v-prefix, missing parts, text parts', () => {
  assert.equal(util.compareVersions('1.2.0', '1.10.0'), -1);
  assert.equal(util.compareVersions('v2.0.0', '1.9.9'), 1);
  assert.equal(util.compareVersions('1.2', '1.2.0'), 0);
  assert.equal(util.compareVersions('1.2.0', 'v1.2.0'), 0);
  assert.equal(util.compareVersions('1.0.0-alpha', '1.0.0-beta'), -1);
  assert.equal(util.compareVersions('1.0.0-beta', '1.0.0-alpha'), 1);
});

test('compareVersions follows semver precedence for prereleases and build metadata', () => {
  assert.equal(util.compareVersions('1.0.0-rc.1', '1.0.0'), -1);
  assert.equal(util.compareVersions('1.0.0', '1.0.0-rc.1'), 1);
  assert.equal(util.compareVersions('1.0.0-rc.2', '1.0.0-rc.10'), -1);
  assert.equal(util.compareVersions('1.0.0-alpha', '1.0.0-alpha.1'), -1);
  assert.equal(util.compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1);
  assert.equal(util.compareVersions('1.0.0-alpha.beta', '1.0.0-alpha.1'), 1);
  assert.equal(util.compareVersions('1.0.0-rc.1', '1.0.0-rc.1'), 0);
  assert.equal(util.compareVersions('1.0.0+build.5', '1.0.0+build.9'), 0);
  assert.equal(util.compareVersions('1.0.0-rc.1+b', '1.0.0'), -1);
  assert.equal(util.compareVersions('1.1.0-rc.1', '1.0.0'), 1);
});

test('changedFileNames: includes previous names of renames; null at the 300-file cap', () => {
  assert.deepEqual(
    util.changedFileNames([{ filename: 'b' }, { filename: 'c', previous_filename: 'a' }]),
    ['b', 'c', 'a'],
  );
  const many = Array.from({ length: util.MAX_LISTED_FILES }, (_, i) => ({ filename: `f${i}` }));
  assert.equal(util.changedFileNames(many), null);
  assert.equal(util.changedFileNames(many.slice(1)).length, util.MAX_LISTED_FILES - 1);
});

test('APPROVE-002: isFailedCheck refuses failure-like conclusions and ignores unfinished runs', () => {
  for (const conclusion of ['failure', 'timed_out', 'action_required', 'startup_failure', null]) {
    assert.equal(util.isFailedCheck({ status: 'completed', conclusion }), true, String(conclusion));
  }
  // cancelled and stale pass, as in strspc-pr-review (see util.js).
  assert.deepEqual(util.CHECK_OK_CONCLUSIONS, ['success', 'neutral', 'skipped', 'cancelled', 'stale']);
  for (const conclusion of ['success', 'neutral', 'skipped', 'cancelled', 'stale']) {
    assert.equal(util.isFailedCheck({ status: 'completed', conclusion }), false, conclusion);
  }
  // Unfinished is "pending", not "failed"; decide.js handles it separately.
  assert.equal(util.isFailedCheck({ status: 'in_progress', conclusion: null }), false);
});

test('stripApiHost and describeError', () => {
  assert.equal(util.stripApiHost('https://api.github.com/repos/o/r/pulls/1'), '/repos/o/r/pulls/1');
  assert.equal(util.describeError({ status: 404, message: 'Not Found' }), '404 Not Found');
  assert.equal(util.describeError(new Error('boom')), 'boom');
  assert.equal(util.describeError('plain'), 'plain');
});

test('makeApiClient enables retries for transient errors', () => {
  let seen;
  const client = util.makeApiClient((token, opts) => { seen = { token, opts }; return 'client'; }, 't0k');
  assert.equal(client, 'client');
  assert.deepEqual(seen, { token: 't0k', opts: { retry: { enabled: true, retries: util.API_RETRIES } } });
});

// --- fetchCheckRuns ---------------------------------------------------------

function checksGithub(pages) {
  const calls = [];
  return {
    calls,
    rest: {
      checks: {
        listForRef: async (params) => {
          calls.push(params);
          const total = pages.reduce((n, p) => n + p.length, 0);
          return { data: { total_count: total, check_runs: pages[params.page - 1] || [] } };
        },
      },
    },
  };
}

const ctx = { runId: 777, job: 'approve' };

test('fetchCheckRuns pages until total_count and keeps the latest attempt per (name, app)', async () => {
  const github = checksGithub([
    [
      { id: 1, name: 'build', app: { id: 1 }, status: 'completed', conclusion: 'failure', started_at: '2026-01-01T00:00:00Z' },
      { id: 2, name: 'lint', app: { id: 1 }, status: 'completed', conclusion: 'success', started_at: '2026-01-01T00:00:00Z' },
    ],
    [
      { id: 3, name: 'build', app: { id: 1 }, status: 'completed', conclusion: 'success', started_at: '2026-01-01T01:00:00Z' },
      { id: 4, name: 'build', app: { id: 2 }, status: 'completed', conclusion: 'neutral', started_at: '2026-01-01T00:00:00Z' },
    ],
  ]);
  const runs = await util.fetchCheckRuns({ github, context: ctx, owner: 'o', repo: 'r', headSha: 'abc' });
  assert.equal(github.calls.length, 2);
  assert.equal(github.calls[0].ref, 'abc');
  const byKey = Object.fromEntries(runs.map((r) => [`${r.name}:${r.app.id}`, r.id]));
  assert.deepEqual(byKey, { 'build:1': 3, 'lint:1': 2, 'build:2': 4 });
});

test('fetchCheckRuns breaks ties on the same timestamp by the higher id', async () => {
  const at = '2026-01-01T00:00:00Z';
  const github = checksGithub([[
    { id: 9, name: 'x', app: { id: 1 }, status: 'completed', conclusion: 'success', started_at: at },
    { id: 5, name: 'x', app: { id: 1 }, status: 'completed', conclusion: 'failure', started_at: at },
  ]]);
  const runs = await util.fetchCheckRuns({ github, context: ctx, owner: 'o', repo: 'r', headSha: 'abc' });
  assert.deepEqual(runs.map((r) => r.id), [9]);
});

test('fetchCheckRuns drops this run and unfinished runs named like its job; keeps finished ones', async () => {
  const github = checksGithub([[
    { id: 1, name: 'anything', status: 'in_progress', details_url: 'https://github.com/o/r/actions/runs/777/job/1' },
    { id: 2, name: 'approve', status: 'queued', details_url: 'https://github.com/o/r/actions/runs/555' },
    { id: 3, name: 'strspc-pr-approval', status: 'in_progress' },
    { id: 4, name: 'extra-self', status: 'in_progress' },
    { id: 5, name: 'approve', status: 'completed', conclusion: 'success' },
    { id: 6, name: 'other', status: 'completed', conclusion: 'success', details_url: 'https://github.com/o/r/actions/runs/7770' },
    null,
  ]]);
  const runs = await util.fetchCheckRuns({
    github, context: ctx, owner: 'o', repo: 'r', headSha: 'abc', selfJobNames: ['extra-self'],
  });
  // 5 is a finished 'approve' (context.job): names are not unique across
  // workflows, so a completed run of that name may be someone's CI.
  assert.deepEqual(runs.map((r) => r.id).sort(), [5, 6]);
});

function companionGithub(pages, events) {
  const github = checksGithub(pages);
  github.runLookups = [];
  github.rest.actions = {
    getWorkflowRun: async ({ run_id }) => {
      github.runLookups.push(run_id);
      if (!(run_id in events)) throw Object.assign(new Error('Not Found'), { status: 404 });
      const r = events[run_id];
      const { event, path = '.github/workflows/auto-approve.yml', head_branch = 'develop' } = typeof r === 'string' ? { event: r } : r;
      return { data: { id: run_id, event, path, head_branch } };
    },
  };
  return github;
}

const actionsApp = { id: 15368, slug: 'github-actions' };
const jobUrl = (run) => `https://github.com/o/r/actions/runs/${run}/job/1`;

test('APPROVE-002: an unfinished auto-approve run is ignored only when Actions runs it for an approver event', async () => {
  assert.deepEqual(util.COMPANION_JOBS, ['auto-approve']);
  const running = { name: 'auto-approve', status: 'in_progress', started_at: '2026-01-01T01:00:00Z' };
  const github = companionGithub([[
    { id: 1, ...running, app: actionsApp, details_url: jobUrl(900) }, // strspc-pr-review: ignored
    { id: 2, ...running, app: actionsApp, details_url: jobUrl(900) }, // same run: one lookup
    { id: 3, ...running, app: { ...actionsApp, id: 1 }, details_url: jobUrl(901) }, // CI on pull_request
    { id: 4, ...running, app: { id: 2, slug: 'some-ci' }, details_url: jobUrl(902) }, // not Actions
    { id: 5, ...running, app: { ...actionsApp, id: 3 }, details_url: 'https://ci.example/build/1' }, // no run id
    { id: 6, ...running, app: { ...actionsApp, id: 4 }, details_url: jobUrl(903) }, // lookup fails
    { id: 7, name: 'auto-approve', app: { ...actionsApp, id: 5 }, status: 'completed', conclusion: 'failure' },
  ]], { 900: 'workflow_run', 901: 'pull_request' });
  const runs = await util.fetchCheckRuns({ github, context: ctx, owner: 'o', repo: 'r', headSha: 'abc' });
  // Unproven companions stay pending; a finished run of the name counts.
  assert.deepEqual(runs.map((r) => r.id).sort(), [3, 4, 5, 6, 7]);
  assert.deepEqual(github.runLookups.sort(), [900, 901, 903]);
});

test('APPROVE-002: a caller job named auto-approve does not exempt CI of that name', async () => {
  const github = companionGithub([[
    { id: 1, name: 'auto-approve', status: 'in_progress', app: actionsApp, details_url: jobUrl(777) }, // this run
    { id: 2, name: 'auto-approve', status: 'in_progress', app: actionsApp, details_url: jobUrl(901) }, // CI
    { id: 3, name: 'auto-approve', status: 'in_progress', app: { ...actionsApp, id: 9 }, details_url: jobUrl(900) },
  ]], { 900: 'pull_request_target', 901: 'pull_request' });
  const runs = await util.fetchCheckRuns({
    github, context: { runId: 777, job: 'auto-approve' }, owner: 'o', repo: 'r', headSha: 'abc', selfJobNames: ['auto-approve'],
  });
  // 1 is this run (by URL), 3 an approver run: both dropped. 2 is CI: waited for.
  assert.deepEqual(runs.map((r) => r.id), [2]);
});

test('APPROVE-002: only a run of the companion-workflow file identifies the companion', async () => {
  // Distinct app ids keep the four apart in the (name, app) dedupe.
  const running = (id, run) => ({
    id, name: 'auto-approve', status: 'in_progress', app: { ...actionsApp, id }, details_url: jobUrl(run),
  });
  const events = {
    900: 'workflow_run', // default path
    901: { event: 'workflow_run', path: '.github/workflows/ci.yml' }, // other workflow, approver event
    902: { event: 'check_run', path: '.github/workflows/auto-approve.yml@refs/heads/develop' }, // ref suffix
    903: { event: 'workflow_run', path: '.github/workflows/pr-review.yml' },
  };
  const ids = async (opts) => (await util.fetchCheckRuns({
    github: companionGithub([[running(1, 900), running(2, 901), running(3, 902), running(4, 903)]], events),
    context: ctx, owner: 'o', repo: 'r', headSha: 'abc', ...opts,
  })).map((r) => r.id).sort();
  assert.equal(util.DEFAULT_COMPANION_WORKFLOW, '.github/workflows/auto-approve.yml');
  // Default: 1 and 3 are the companion; 2 and 4 are other workflows and stay pending.
  assert.deepEqual(await ids({}), [2, 4]);
  // A renamed caller file is named explicitly.
  assert.deepEqual(await ids({ companionWorkflow: '.github/workflows/pr-review.yml' }), [1, 2, 3]);
  // '' (what companion-workflow: off resolves to) turns the exemption off, without a lookup.
  const github = companionGithub([[running(1, 900)]], events);
  const runs = await util.fetchCheckRuns({ github, context: ctx, owner: 'o', repo: 'r', headSha: 'abc', companionWorkflow: '' });
  assert.deepEqual(runs.map((r) => r.id), [1]);
  assert.deepEqual(github.runLookups, []);
});

test('APPROVE-002: every approver event identifies the companion; CI events never do', async () => {
  for (const event of ['pull_request_target', 'pull_request_review', 'check_run', 'workflow_run', 'pull_request', 'push', 'merge_group']) {
    const github = companionGithub([[
      { id: 1, name: 'auto-approve', status: 'queued', app: actionsApp, details_url: jobUrl(900) },
    ]], { 900: event });
    const runs = await util.fetchCheckRuns({ github, context: ctx, owner: 'o', repo: 'r', headSha: 'abc' });
    assert.equal(runs.length, util.COMPANION_EVENTS.has(event) ? 0 : 1, event);
  }
  assert.ok(!util.COMPANION_EVENTS.has('pull_request'));
});

test('APPROVE-002: a failing CI job sharing this job\'s name still blocks; cancelled siblings pass', async () => {
  const github = checksGithub([[
    { id: 1, name: 'pr-approval', app: { id: 1 }, status: 'completed', conclusion: 'cancelled' },
    { id: 2, name: 'approve', app: { id: 1 }, status: 'completed', conclusion: 'cancelled' },
    { id: 3, name: 'ci', app: { id: 1 }, status: 'completed', conclusion: 'failure' },
    { id: 4, name: 'lint', app: { id: 1 }, status: 'completed', conclusion: 'cancelled' },
    { id: 5, name: 'pr-approval', app: { id: 2 }, status: 'completed', conclusion: 'failure' },
  ]]);
  const runs = await util.fetchCheckRuns({ github, context: ctx, owner: 'o', repo: 'r', headSha: 'abc' });
  assert.deepEqual(runs.map((r) => r.id).sort(), [1, 2, 3, 4, 5]);
  assert.deepEqual(runs.filter(util.isFailedCheck).map((r) => r.id).sort(), [3, 5]);
});

test('APPROVE-002/014: a default-branch run of this job or the companion is ignored, finished or not', async () => {
  const self = '.github/workflows/pr-approval.yml';
  const check = (id, name, run, status = 'completed', conclusion = 'failure') => ({
    id, name, status, conclusion: status === 'completed' ? conclusion : null, app: { ...actionsApp, id }, details_url: jobUrl(run),
  });
  const events = {
    900: { event: 'schedule', path: self },
    901: { event: 'workflow_dispatch', path: self, head_branch: 'develop' },
    902: { event: 'workflow_dispatch', path: self, head_branch: 'feature/x' }, // a branch's copy
    903: { event: 'schedule', path: '.github/workflows/nightly.yml' }, // other workflow, same job name
    904: { event: 'pull_request_review', path: self }, // the PR's copy of the file: still counts
    910: { event: 'schedule' }, // companion sweep, default auto-approve.yml
    911: { event: 'schedule', path: '.github/workflows/other.yml' },
    920: { event: 'check_run', path: self }, // judged another PR (cg2)
    921: { event: 'workflow_run', path: self },
    922: { event: 'workflow_run', path: '.github/workflows/nightly.yml' }, // other workflow, same job name
    930: { event: 'workflow_run' }, // companion, default auto-approve.yml
    940: { event: 'pull_request_target', path: self },
  };
  const pages = [[
    check(1, 'strspc-pr-approval', 900),
    check(2, 'strspc-pr-approval', 901),
    check(3, 'strspc-pr-approval', 902),
    check(4, 'strspc-pr-approval', 903),
    check(5, 'strspc-pr-approval', 904),
    check(6, 'auto-approve', 910, 'in_progress'),
    check(7, 'auto-approve', 910),
    check(8, 'auto-approve', 911),
    check(9, 'strspc-pr-approval', 900, 'in_progress'),
    check(10, 'strspc-pr-approval', 920),
    check(11, 'strspc-pr-approval', 921),
    check(12, 'strspc-pr-approval', 922),
    check(13, 'auto-approve', 930),
    check(14, 'strspc-pr-approval', 940),
  ]];
  const ids = async (opts) => (await util.fetchCheckRuns({
    github: companionGithub(pages, events), context: ctx, owner: 'o', repo: 'r', headSha: 'abc', ...opts,
  })).map((r) => r.id).sort((a, b) => a - b);
  assert.deepEqual(await ids({ selfWorkflow: self, defaultBranch: 'develop' }), [3, 4, 5, 8, 12]);
  // Without the default branch, no dispatch is proven to be of it.
  assert.deepEqual(await ids({ selfWorkflow: self }), [2, 3, 4, 5, 8, 12]);
  // Without its own workflow file, this job's finished runs all count; the
  // unfinished one is still its own.
  assert.deepEqual(await ids({ defaultBranch: 'develop' }), [1, 2, 3, 4, 5, 8, 10, 11, 12, 14]);
  // companion-workflow: off drops the companion's exemption too.
  assert.deepEqual(await ids({ selfWorkflow: self, defaultBranch: 'develop', companionWorkflow: '' }), [3, 4, 5, 6, 7, 8, 12, 13]);
});

test('fetchCheckRuns stops on an empty page even if total_count says more', async () => {
  const github = {
    rest: { checks: { listForRef: async () => ({ data: { total_count: 50, check_runs: [] } }) } },
  };
  assert.deepEqual(await util.fetchCheckRuns({ github, context: ctx, owner: 'o', repo: 'r', headSha: 'a' }), []);
});

// --- compareHead -------------------------------------------------------------

test('compareHead compares heads/<base>...<sha> and reports files and merge base', async () => {
  let params;
  const github = {
    rest: {
      repos: {
        compareCommitsWithBasehead: async (p) => {
          params = p;
          return { data: { files: [{ filename: 'a' }], merge_base_commit: { sha: 'mb' }, total_commits: 2 } };
        },
      },
    },
  };
  const r = await util.compareHead({ github, owner: 'o', repo: 'r', baseRef: 'main', headSha: 'h' });
  assert.equal(params.basehead, 'heads/main...h');
  assert.deepEqual(r, { names: ['a'], files: [{ filename: 'a' }], mergeBase: 'mb', totalCommits: 2, behindBy: 0 });
});

test('compareHead returns null files and names when the listing is capped or missing', async () => {
  const many = Array.from({ length: util.MAX_LISTED_FILES }, (_, i) => ({ filename: `f${i}` }));
  const mk = (data) => ({ rest: { repos: { compareCommitsWithBasehead: async () => ({ data }) } } });
  const capped = await util.compareHead({ github: mk({ files: many }), owner: 'o', repo: 'r', baseRef: 'm', headSha: 'h' });
  assert.equal(capped.names, null);
  assert.equal(capped.files, null);
  assert.equal(capped.mergeBase, null);
  const none = await util.compareHead({ github: mk({}), owner: 'o', repo: 'r', baseRef: 'm', headSha: 'h' });
  assert.equal(none.names, null);
  assert.equal(none.files, null);
});

// --- dismissReview ------------------------------------------------------------

const httpError = (status, message = 'err') => Object.assign(new Error(message), { status });

test('dismissReview uses the bot client when it succeeds', async () => {
  const calls = [];
  const github = { rest: { pulls: { dismissReview: async () => { calls.push('github'); } } } };
  const botGithub = { rest: { pulls: { dismissReview: async () => { calls.push('bot'); return 'ok'; } } } };
  assert.equal(await util.dismissReview({ github, botGithub, params: {} }), 'ok');
  assert.deepEqual(calls, ['bot']);
});

test('dismissReview falls back to the workflow token on 401/403', async () => {
  for (const status of [401, 403]) {
    const calls = [];
    const github = { rest: { pulls: { dismissReview: async (p) => { calls.push(['github', p.review_id]); return 'fallback'; } } } };
    const botGithub = { rest: { pulls: { dismissReview: async () => { calls.push(['bot']); throw httpError(status); } } } };
    assert.equal(await util.dismissReview({ github, botGithub, params: { review_id: 7 } }), 'fallback');
    assert.deepEqual(calls, [['bot'], ['github', 7]]);
  }
});

test('dismissReview rethrows other errors, and 403 when the bot client is the workflow client', async () => {
  const bot = { rest: { pulls: { dismissReview: async () => { throw httpError(500); } } } };
  const gh = { rest: { pulls: { dismissReview: async () => 'never' } } };
  await assert.rejects(util.dismissReview({ github: gh, botGithub: bot, params: {} }), { status: 500 });
  const same = { rest: { pulls: { dismissReview: async () => { throw httpError(403); } } } };
  await assert.rejects(util.dismissReview({ github: same, botGithub: same, params: {} }), { status: 403 });
});
