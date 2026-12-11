// SPDX-License-Identifier: Apache-2.0
// Tests scripts/rollout.sh against a fake gh that serves a repository's state
// from a JSON file and records every variable it is asked to write.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'rollout.sh');
const REPO = 'Acme/widget';

const STUB = `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.env.STUB_STATE;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const out = (v) => { process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); process.exit(0); };
const fail = (msg) => { process.stderr.write(msg + '\\n'); process.exit(1); };
// Like gh, an HTTP error also prints the response body to stdout.
const notFound = () => { process.stdout.write('{"message":"Not Found","status":"404"}'); fail('gh: Not Found (HTTP 404)'); };
const flag = (name) => args[args.indexOf(name) + 1];
const vars = (m) => ({ variables: Object.entries(m).map(([name, value]) => ({ name, value })) });

if (args[0] === 'api') {
  let endpoint;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '-H') { i++; continue; }
    if (!args[i].startsWith('-')) { endpoint = args[i]; break; }
  }
  const [p, q] = endpoint.split('?');
  const ref = new URLSearchParams(q || '').get('ref');
  const repo = '${REPO}';
  if (p === 'repos/' + repo) out({ default_branch: state.default_branch });
  if (p === 'repos/' + repo + '/actions/variables') out(vars(state.repo_vars));
  if (p === 'repos/' + repo + '/actions/organization-variables') {
    if (state.org_vars_error) fail(state.org_vars_error);
    if (!state.org_vars) fail('HTTP 404: Not Found');
    out(vars(state.org_vars));
  }
  // With --paginate, one page per secret, as gh prints a page per object.
  const pages = (names) => args.includes('--paginate')
    ? out(names.map((name) => JSON.stringify({ secrets: [{ name }] })).join('\\n') || '{"secrets":[]}')
    : out({ secrets: names.slice(0, 1).map((name) => ({ name })) });
  if (p === 'repos/' + repo + '/actions/secrets') {
    if (!state.secrets) fail('HTTP 403');
    pages(state.secrets);
  }
  if (p === 'repos/' + repo + '/actions/organization-secrets') {
    if (!state.org_secrets) fail('HTTP 403');
    pages(state.org_secrets);
  }
  const pull = p.match(/^repos\\/[^/]+\\/[^/]+\\/pulls\\/(\\d+)$/);
  if (pull) {
    if (!(state.pulls && pull[1] in state.pulls)) fail('HTTP 404: Not Found');
    out({ number: Number(pull[1]), base: { ref: state.pulls[pull[1]] } });
  }
  const m = p.match(/^repos\\/([^/]+\\/[^/]+)\\/contents\\/(.+)$/);
  if (m) {
    const key = m[1] + '@' + ref + ':' + m[2];
    if (state.file_errors && key in state.file_errors) fail(state.file_errors[key]);
    if (key in state.files) out(state.files[key]);
    notFound();
  }
  fail('stub: unknown endpoint ' + endpoint);
}
if (args[0] === 'run' && args[1] === 'list') {
  out(state.runs.map(({ id, conclusion, event }) => ({ databaseId: id, conclusion, event })));
}
if (args[0] === 'run' && args[1] === 'view') {
  const run = state.runs.find((r) => String(r.id) === args[2]);
  out(run ? run.log : '');
}
// fail_writes: a write fails unapplied, three times (rollout.sh retries a 5xx twice);
// applied_then_fail: it lands each time, then reports a 502. The restore succeeds.
const thrice = (list) => {
  const left = (state[list] || {})[args[2]];
  if (!left) return false;
  state[list][args[2]] = left - 1; save(); return true;
};
const failing = (names) => Object.fromEntries((names || []).map((n) => [n, 3]));
if (!state.armed) { state.armed = true; state.fail_writes = failing(state.fail_writes); state.applied_then_fail = failing(state.applied_then_fail); save(); }
if (args[0] === 'variable' && thrice('fail_writes')) fail('HTTP 502: Bad Gateway');
const thenFail = args[0] === 'variable' && thrice('applied_then_fail');
if (args[0] === 'variable' && args[1] === 'set') {
  state.repo_vars[args[2]] = flag('--body');
  state.calls.push('set ' + args[2] + '=' + flag('--body'));
  save(); if (thenFail) fail('HTTP 502: Bad Gateway'); out('');
}
if (args[0] === 'variable' && args[1] === 'delete') {
  if (!(args[2] in state.repo_vars)) fail('HTTP 404');
  delete state.repo_vars[args[2]];
  state.calls.push('delete ' + args[2]);
  save(); if (thenFail) fail('HTTP 502: Bad Gateway'); out('');
}
fail('stub: unknown command ' + args.join(' '));
`;

// The lines of templates/pr-approval.yml the script looks for.
const CALLER = [
  'jobs:',
  '  pr-approval:',
  '    steps:',
  '      - id: app',
  "        if: vars.STRSPC_PR_APPROVAL_MERGE == 'true'",
  '        uses: actions/create-github-app-token@abc # v3',
  '      - uses: SteerSpec/strspc-pr-approval@abc123 # v1.4.0',
  '        with:',
  '          bot-login: ${{ vars.STRSPC_PR_APPROVAL_BOT_LOGIN }}',
  '          approve-token: ${{ secrets.PR_APPROVAL_BOT_TOKEN }}',
  '          merge-token: ${{ steps.app.outputs.token }}',
  '          dry-run: ${{ vars.STRSPC_PR_APPROVAL_DRY_RUN }}',
].join('\n');

// strspc-pr-review's caller, before and after its exclude-heads/exclude-bases inputs.
const reviewCaller = (ref, withExclude) => [
  'jobs:',
  '  auto-approve:',
  '    steps:',
  `      - uses: SteerSpec/strspc-pr-review@${ref} # v1`,
  '        with:',
  '          base-branch: ${{ vars.STRSPC_PR_AUTO_APPROVE_BASE_BRANCH }}',
  ...(withExclude
    ? ['          exclude-heads: ${{ vars.STRSPC_PR_AUTO_APPROVE_EXCLUDE_HEADS }}',
      '          exclude-bases: ${{ vars.STRSPC_PR_AUTO_APPROVE_EXCLUDE_BASES }}']
    : ['          # exclude-heads: ${{ vars.STRSPC_PR_AUTO_APPROVE_EXCLUDE_HEADS }}']),
].join('\n');

// A repository in dry-run, as strspc-pr-approval was before going live.
function dogfood() {
  return {
    default_branch: 'develop',
    repo_vars: {
      STRSPC_PR_APPROVAL_DRY_RUN: 'true',
      STRSPC_PR_AUTO_APPROVE_BASE_BRANCH: 'develop,main',
      STRSPC_PR_AUTO_APPROVE_PROMOTION_BRANCHES: 'develop:main',
      STRSPC_PR_AUTO_APPROVE_RELEASE_BRANCHES: 'develop:main',
      STRSPC_PR_AUTO_APPROVE_RELEASE_AUTHOR: 'steerspec-sync[bot]',
      UNRELATED: 'kept',
    },
    org_vars: { STRSPC_PR_APPROVAL_BOT_LOGIN: 'bot', STRSPC_PR_AUTO_APPROVE_BASE_BRANCH: 'main' },
    secrets: [],
    org_secrets: ['PR_APPROVAL_BOT_TOKEN', 'STEERSPEC_APP_ID', 'STEERSPEC_PRIVATE_KEY'],
    files: {
      [`${REPO}@develop:.github/workflows/pr-approval.yml`]: CALLER,
      [`${REPO}@develop:.strspc/pr-approval.yml`]: 'policies: []',
      [`${REPO}@main:.strspc/pr-approval.yml`]: 'policies: []',
      [`${REPO}@develop:.github/workflows/auto-approve.yml`]: reviewCaller('old', false),
      'SteerSpec/strspc-pr-review@old:action.yml': 'inputs:\n  base-branch:\n',
      'SteerSpec/strspc-pr-review@heads:action.yml': 'inputs:\n  exclude-heads:\n  # exclude-bases:\n',
      'SteerSpec/strspc-pr-review@new:action.yml': 'inputs:\n  exclude-heads:\n  exclude-bases:\n',
    },
    runs: [
      { id: 1, conclusion: 'success', event: 'schedule', log: 'pr-approval pr=9 decision=dry-run reason=sweep' },
      { id: 2, conclusion: 'success', event: 'pull_request_target',
        log: 'x\tUNKNOWN STEP\tpr-approval pr=7 decision=dry-run reason=[release] would approve\n' },
      { id: 3, conclusion: 'success', event: 'pull_request_target', log: 'pr-approval pr=8 decision=skip reason=no policy' },
    ],
    pulls: { 7: 'main', 8: 'main', 9: 'main' },
    calls: [],
  };
}

function setup(state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollout-'));
  const gh = path.join(dir, 'gh');
  fs.writeFileSync(gh, STUB, { mode: 0o755 });
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const run = (...args) => {
    const r = spawnSync('bash', [SCRIPT, REPO, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ROLLOUT_GH_RETRY_DELAY: '0', ROLLOUT_GH: gh, STUB_STATE: stateFile, XDG_STATE_HOME: path.join(dir, 'state') },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const read = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const backups = () => {
    const d = path.join(dir, 'state', 'strspc-pr-approval', 'rollout');
    return fs.existsSync(d) ? fs.readdirSync(d).map((f) => path.join(d, f)) : [];
  };
  return { run, read, backups };
}

test('live prints the plan and writes nothing without --apply', () => {
  const t = setup(dogfood());
  const r = t.run('live', '--merge');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /delete STRSPC_PR_APPROVAL_DRY_RUN/);
  assert.match(r.out, /set {4}STRSPC_PR_APPROVAL_MERGE=true/);
  assert.match(r.out, /set {4}STRSPC_PR_AUTO_APPROVE_BASE_BRANCH=develop /);
  assert.match(r.out, /delete STRSPC_PR_AUTO_APPROVE_PROMOTION_BRANCHES/);
  assert.match(r.out, /delete STRSPC_PR_AUTO_APPROVE_RELEASE_BRANCHES/);
  assert.match(r.out, /delete STRSPC_PR_AUTO_APPROVE_RELEASE_AUTHOR/);
  assert.match(r.out, /pass --apply/);
  assert.deepEqual(t.read().calls, []);
  assert.deepEqual(t.backups(), []);
});

test('live --apply backs up, writes, reads back, and a rerun changes nothing', () => {
  const t = setup(dogfood());
  const r = t.run('live', '--merge', '--apply');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(t.read().repo_vars, {
    STRSPC_PR_APPROVAL_MERGE: 'true',
    STRSPC_PR_AUTO_APPROVE_BASE_BRANCH: 'develop',
    UNRELATED: 'kept',
  });
  const [backup] = t.backups();
  const saved = JSON.parse(fs.readFileSync(backup, 'utf8'));
  assert.equal(saved.repo, REPO);
  assert.equal(saved.variables.STRSPC_PR_APPROVAL_DRY_RUN, 'true');
  assert.equal(saved.variables.UNRELATED, undefined, 'only the managed variables are saved');

  const again = t.run('live', '--merge', '--apply');
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /nothing to change/);
  assert.equal(t.backups().length, 1, 'no backup when nothing changes');
});

test('rollback restores the backup, deleting what it did not hold', () => {
  const t = setup(dogfood());
  assert.equal(t.run('live', '--merge', '--apply').code, 0);
  const [backup] = t.backups();
  const r = t.run('rollback', '--from', backup, '--apply');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(t.read().repo_vars, dogfood().repo_vars);
});

test('rollback refuses a backup of another repository', () => {
  const t = setup(dogfood());
  const file = path.join(os.tmpdir(), `rollout-other-${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ repo: 'Acme/other', variables: {} }));
  const r = t.run('rollback', '--from', file, '--apply');
  assert.equal(r.code, 1);
  assert.match(r.err, /backup of 'Acme\/other'/);
  assert.deepEqual(t.read().calls, []);
});

test('live never leaves pr-review with an empty base-branch', () => {
  const s = dogfood();
  s.repo_vars.STRSPC_PR_AUTO_APPROVE_BASE_BRANCH = 'main';
  const t = setup(s);
  const r = t.run('live', '--apply', '--force');
  assert.equal(r.code, 1);
  assert.match(r.out, /blocked: strspc-pr-review's base-branch is 'main'/);
  assert.deepEqual(t.read().calls, []);
});

test('live is fine with exclude-bases already covering the target', () => {
  const s = dogfood();
  s.repo_vars.STRSPC_PR_AUTO_APPROVE_BASE_BRANCH = 'main';
  s.repo_vars.STRSPC_PR_AUTO_APPROVE_EXCLUDE_BASES = 'main';
  s.files[`${REPO}@develop:.github/workflows/auto-approve.yml`] = reviewCaller('new', true);
  const t = setup(s);
  const r = t.run('live');
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /BASE_BRANCH=/);
});

test('live needs a dry-run decision from a PR event, unless forced', () => {
  const s = dogfood();
  s.runs = s.runs.filter((r) => r.event === 'schedule' || /skip/.test(r.log));
  const t = setup(s);
  const r = t.run('live', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.out, /check: no pr-approval decision that acts on a PR into main/);
  assert.deepEqual(t.read().calls, []);
  assert.equal(t.run('live', '--apply', '--force').code, 0);
});

test('live overrides an organization dry-run with a repository false', () => {
  const s = dogfood();
  delete s.repo_vars.STRSPC_PR_APPROVAL_DRY_RUN;
  s.org_vars.STRSPC_PR_APPROVAL_DRY_RUN = 'true';
  const t = setup(s);
  const r = t.run('live');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /set {4}STRSPC_PR_APPROVAL_DRY_RUN=false/);
});

test('live is blocked without the policy on the promotion target', () => {
  const s = dogfood();
  delete s.files[`${REPO}@main:.strspc/pr-approval.yml`];
  const t = setup(s);
  const r = t.run('live');
  assert.equal(r.code, 1);
  assert.match(r.out, /blocked: \.strspc\/pr-approval\.yml is not on main/);
});

test('live --merge is blocked when the App secrets are not visible', () => {
  const s = dogfood();
  s.org_secrets = ['PR_APPROVAL_BOT_TOKEN'];
  const t = setup(s);
  const r = t.run('live', '--merge');
  assert.equal(r.code, 1);
  assert.match(r.out, /blocked: secret STEERSPEC_APP_ID is not visible/);
});

test('dry-run is blocked without the caller, and sets the variable with it', () => {
  const s = dogfood();
  delete s.repo_vars.STRSPC_PR_APPROVAL_DRY_RUN;
  delete s.files[`${REPO}@develop:.github/workflows/pr-approval.yml`];
  let r = setup(s).run('dry-run', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.out, /blocked: \.github\/workflows\/pr-approval\.yml is not on develop/);

  const s2 = dogfood();
  delete s2.repo_vars.STRSPC_PR_APPROVAL_DRY_RUN;
  const t2 = setup(s2);
  r = t2.run('dry-run', '--apply');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(t2.read().calls, ['set STRSPC_PR_APPROVAL_DRY_RUN=true']);
});

test('exclude is blocked until the pr-review caller and release support it', () => {
  const s = dogfood();
  delete s.repo_vars.STRSPC_PR_APPROVAL_DRY_RUN;
  const r = setup(s).run('exclude', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.out, /does not pass exclude-heads/);
  assert.match(r.out, /strspc-pr-review@old has no exclude-heads input/);

  s.files[`${REPO}@develop:.github/workflows/auto-approve.yml`] = reviewCaller('new', true);
  const t = setup(s);
  const ok = t.run('exclude', '--apply', '--bases', 'main');
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(t.read().calls, [
    'set STRSPC_PR_AUTO_APPROVE_EXCLUDE_HEADS=chore/sync-release-*,chore/core-*,steerspec-sync/**',
    'set STRSPC_PR_AUTO_APPROVE_EXCLUDE_BASES=main',
  ]);
});

test('exclude waits for pr-approval to leave dry-run, unless forced', () => {
  const s = dogfood();
  s.files[`${REPO}@develop:.github/workflows/auto-approve.yml`] = reviewCaller('new', true);
  const t = setup(s);
  const r = t.run('exclude', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.out, /check: pr-approval is still in dry-run/);
  assert.equal(t.run('exclude', '--apply', '--force').code, 0);
});

test('status reports the stage, the variables with their source, and the decisions', () => {
  const r = setup(dogfood()).run('status');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /stage: dry-run/);
  assert.match(r.out, /STRSPC_PR_APPROVAL_BOT_LOGIN +bot +org/);
  assert.match(r.out, /STRSPC_PR_AUTO_APPROVE_BASE_BRANCH +develop,main +repo/);
  assert.match(r.out, /pr=7 decision=dry-run/);
  assert.doesNotMatch(r.out, /pr=9/, 'sweep runs are not read');
  assert.doesNotMatch(r.out, /decision=skip/);
});

test('a caller input that is only commented out does not count', () => {
  const s = dogfood();
  delete s.repo_vars.STRSPC_PR_APPROVAL_DRY_RUN;
  s.files[`${REPO}@develop:.github/workflows/pr-approval.yml`] = CALLER.replace(
    '          dry-run: ${{', '          # dry-run: ${{');
  const r = setup(s).run('dry-run');
  assert.equal(r.code, 1);
  assert.match(r.out, /does not pass dry-run/);
});

test('live --merge needs the App-token step guarded by the merge variable', () => {
  const s = dogfood();
  s.files[`${REPO}@develop:.github/workflows/pr-approval.yml`] = CALLER.replace(
    "        if: vars.STRSPC_PR_APPROVAL_MERGE == 'true'", "        # if: vars.STRSPC_PR_APPROVAL_MERGE == 'true'");
  const r = setup(s).run('live', '--merge');
  assert.equal(r.code, 1);
  assert.match(r.out, /no actions\/create-github-app-token step `id: app` guarded by/);
});

test('live --merge fails closed when the secrets cannot be listed', () => {
  const s = dogfood();
  s.secrets = null;
  s.org_secrets = null;
  const r = setup(s).run('live', '--merge');
  assert.equal(r.code, 1);
  assert.match(r.out, /blocked: could not list the secrets .* STEERSPEC_APP_ID is unverified/);
});

test('an organization-variable error other than 404 stops the run', () => {
  const s = dogfood();
  s.org_vars_error = 'HTTP 403: Forbidden';
  const r = setup(s).run('live');
  assert.equal(r.code, 1);
  assert.match(r.err, /cannot list the organization variables/);
});

test('live is blocked when the policy is missing on a default branch that is the target', () => {
  const s = dogfood();
  s.default_branch = 'main';
  s.files[`${REPO}@main:.github/workflows/pr-approval.yml`] = CALLER;
  s.files[`${REPO}@main:.github/workflows/auto-approve.yml`] = reviewCaller('old', false);
  delete s.files[`${REPO}@main:.strspc/pr-approval.yml`];
  const r = setup(s).run('live');
  assert.equal(r.code, 1);
  assert.match(r.out, /blocked: \.strspc\/pr-approval\.yml is not on main/);
});

test('live is blocked when pr-review does not read the base-branch variable', () => {
  const s = dogfood();
  s.files[`${REPO}@develop:.github/workflows/auto-approve.yml`] = reviewCaller('old', false)
    .replace('${{ vars.STRSPC_PR_AUTO_APPROVE_BASE_BRANCH }}', 'develop,main');
  const r = setup(s).run('live');
  assert.equal(r.code, 1);
  assert.match(r.out, /does not pass base-branch/);
});

test('exclude needs the pr-approval caller', () => {
  const s = dogfood();
  delete s.repo_vars.STRSPC_PR_APPROVAL_DRY_RUN;
  delete s.files[`${REPO}@develop:.github/workflows/pr-approval.yml`];
  s.files[`${REPO}@develop:.github/workflows/auto-approve.yml`] = reviewCaller('new', true);
  const r = setup(s).run('exclude');
  assert.equal(r.code, 1);
  assert.match(r.out, /pr-approval\.yml is not on develop/);
});

test('exclude --bases needs a release with exclude-bases', () => {
  const s = dogfood();
  delete s.repo_vars.STRSPC_PR_APPROVAL_DRY_RUN;
  s.files[`${REPO}@develop:.github/workflows/auto-approve.yml`] = reviewCaller('heads', true);
  const t = setup(s);
  assert.equal(t.run('exclude').code, 0);
  const r = t.run('exclude', '--bases', 'main');
  assert.equal(r.code, 1);
  assert.match(r.out, /strspc-pr-review@heads has no exclude-bases input/);
});

test('a caller that does not run the action does not count', () => {
  const s = dogfood();
  s.files[`${REPO}@develop:.github/workflows/pr-approval.yml`] = CALLER.replace(
    '      - uses: SteerSpec/strspc-pr-approval@abc123', '      # - uses: SteerSpec/strspc-pr-approval@abc123');
  let r = setup(s).run('live');
  assert.equal(r.code, 1);
  assert.match(r.out, /has no step that uses SteerSpec\/strspc-pr-approval/);

  const s2 = dogfood();
  s2.files[`${REPO}@develop:.github/workflows/auto-approve.yml`] = reviewCaller('old', false)
    .replace('      - uses: SteerSpec/strspc-pr-review@old', '      # - uses: SteerSpec/strspc-pr-review@new\n      - run: true');
  r = setup(s2).run('live');
  assert.equal(r.code, 1);
  assert.match(r.out, /auto-approve\.yml has no step that uses SteerSpec\/strspc-pr-review/);
});

test('exclude needs the policy on the default branch', () => {
  const s = dogfood();
  delete s.repo_vars.STRSPC_PR_APPROVAL_DRY_RUN;
  delete s.files[`${REPO}@develop:.strspc/pr-approval.yml`];
  s.files[`${REPO}@develop:.github/workflows/auto-approve.yml`] = reviewCaller('new', true);
  const r = setup(s).run('exclude');
  assert.equal(r.code, 1);
  assert.match(r.out, /pr-approval\.yml is not on develop: the excluded bot PRs/);
});

test('a dispatched sweep is not evidence of a dry-run decision', () => {
  const s = dogfood();
  s.runs = [{ id: 5, conclusion: 'success', event: 'workflow_dispatch', log: 'pr-approval pr=7 decision=dry-run reason=x' }];
  const r = setup(s).run('live');
  assert.equal(r.code, 1);
  assert.match(r.out, /check: no pr-approval decision that acts on a PR into main/);
});

test('an unreadable caller stops the run instead of counting as missing', () => {
  const s = dogfood();
  s.file_errors = { [`${REPO}@develop:.github/workflows/auto-approve.yml`]: 'HTTP 502: Bad Gateway' };
  const r = setup(s).run('live');
  assert.equal(r.code, 3);
  assert.match(r.err, /cannot read \.github\/workflows\/auto-approve\.yml/);
});

test('an input with a fallback after the variable does not count', () => {
  const s = dogfood();
  s.files[`${REPO}@develop:.github/workflows/pr-approval.yml`] = CALLER.replace(
    '${{ vars.STRSPC_PR_APPROVAL_DRY_RUN }}', "${{ vars.STRSPC_PR_APPROVAL_DRY_RUN || 'true' }}");
  const r = setup(s).run('live');
  assert.equal(r.code, 1);
  assert.match(r.out, /does not pass dry-run/);
});

test('inputs only count in the step that uses the action', () => {
  const s = dogfood();
  s.files[`${REPO}@develop:.github/workflows/pr-approval.yml`] = CALLER
    .replace('          dry-run: ${{ vars.STRSPC_PR_APPROVAL_DRY_RUN }}', '')
    + '\n      - uses: some/other@v1\n        with:\n          dry-run: ${{ vars.STRSPC_PR_APPROVAL_DRY_RUN }}';
  const r = setup(s).run('live');
  assert.equal(r.code, 1);
  assert.match(r.out, /does not pass dry-run/);
});

test('an organization dry-run of TRUE counts as true', () => {
  const s = dogfood();
  delete s.repo_vars.STRSPC_PR_APPROVAL_DRY_RUN;
  s.org_vars.STRSPC_PR_APPROVAL_DRY_RUN = ' TRUE ';
  const r = setup(s).run('live');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /set {4}STRSPC_PR_APPROVAL_DRY_RUN=false/);
});

test('exclude-bases covering the target needs a release with that input', () => {
  const s = dogfood();
  s.repo_vars.STRSPC_PR_AUTO_APPROVE_EXCLUDE_BASES = 'main';
  s.files[`${REPO}@develop:.github/workflows/auto-approve.yml`] = reviewCaller('heads', true);
  const r = setup(s).run('live');
  assert.equal(r.code, 1);
  assert.match(r.out, /strspc-pr-review@heads has no exclude-bases input/);
});

test('live checks the base-branch wiring even when no rewrite is needed', () => {
  const s = dogfood();
  s.repo_vars.STRSPC_PR_AUTO_APPROVE_BASE_BRANCH = 'develop';
  s.files[`${REPO}@develop:.github/workflows/auto-approve.yml`] = reviewCaller('old', false)
    .replace('${{ vars.STRSPC_PR_AUTO_APPROVE_BASE_BRANCH }}', 'main');
  const r = setup(s).run('live');
  assert.equal(r.code, 1);
  assert.match(r.out, /does not pass base-branch/);
});

test('exclude --bases needs a policy on each base, and gates on a pattern', () => {
  const s = dogfood();
  delete s.repo_vars.STRSPC_PR_APPROVAL_DRY_RUN;
  s.files[`${REPO}@develop:.github/workflows/auto-approve.yml`] = reviewCaller('new', true);
  const t = setup(s);
  let r = t.run('exclude', '--bases', 'release');
  assert.equal(r.code, 1);
  assert.match(r.out, /blocked: \.strspc\/pr-approval\.yml is not on release/);
  r = t.run('exclude', '--bases', 'release/*');
  assert.equal(r.code, 1);
  assert.match(r.out, /check: --bases 'release\/\*' is a pattern/);
});

test('live hands off the routing first and turns dry-run off last', () => {
  const t = setup(dogfood());
  assert.equal(t.run('live', '--merge', '--apply').code, 0);
  assert.deepEqual(t.read().calls, [
    'set STRSPC_PR_AUTO_APPROVE_BASE_BRANCH=develop',
    'delete STRSPC_PR_AUTO_APPROVE_PROMOTION_BRANCHES',
    'delete STRSPC_PR_AUTO_APPROVE_RELEASE_BRANCHES',
    'delete STRSPC_PR_AUTO_APPROVE_RELEASE_AUTHOR',
    'set STRSPC_PR_APPROVAL_MERGE=true',
    'delete STRSPC_PR_APPROVAL_DRY_RUN',
  ]);
});

test('rollback puts dry-run back first', () => {
  const t = setup(dogfood());
  assert.equal(t.run('live', '--merge', '--apply').code, 0);
  const [backup] = t.backups();
  assert.equal(t.run('rollback', '--from', backup, '--apply').code, 0);
  const calls = t.read().calls.slice(6);
  assert.equal(calls[0], 'delete STRSPC_PR_APPROVAL_MERGE');
  assert.equal(calls[1], 'set STRSPC_PR_APPROVAL_DRY_RUN=true');
});

test('a failed write restores what was already written', () => {
  const s = dogfood();
  s.fail_writes = ['STRSPC_PR_AUTO_APPROVE_RELEASE_AUTHOR'];
  const t = setup(s);
  const r = t.run('live', '--merge', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.err, /could not delete STRSPC_PR_AUTO_APPROVE_RELEASE_AUTHOR/);
  assert.deepEqual(t.read().repo_vars, dogfood().repo_vars);
  assert.ok(!t.read().calls.some((c) => c.includes('DRY_RUN')), 'dry-run was never touched');
});

test('live without --merge turns an effective merge off', () => {
  const s = dogfood();
  s.org_vars.STRSPC_PR_APPROVAL_MERGE = 'true';
  const r = setup(s).run('live');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /set {4}STRSPC_PR_APPROVAL_MERGE=false/);
});

test('secrets are found past the first page', () => {
  const s = dogfood();
  s.org_secrets = ['A', 'B', 'PR_APPROVAL_BOT_TOKEN', 'STEERSPEC_APP_ID', 'STEERSPEC_PRIVATE_KEY'];
  const r = setup(s).run('live', '--merge');
  assert.equal(r.code, 0, r.out + r.err);
});

test('usage errors exit 2', () => {
  const t = setup(dogfood());
  assert.equal(t.run('promote').code, 2);
  assert.equal(t.run('live', '--bogus').code, 2);
});

test('an empty --target is refused', () => {
  const r = setup(dogfood()).run('live', '--target', '');
  assert.notEqual(r.code, 0);
  assert.match(r.err, /--target needs a branch/);
});

test('live needs a decision that acts on a PR into each target', () => {
  const s = dogfood();
  s.pulls = { 7: 'develop', 8: 'main', 9: 'main' }; // the only acting decision was into develop
  const t = setup(s);
  const r = t.run('live', '--apply');
  assert.equal(r.code, 1);
  assert.match(r.out, /check: no pr-approval decision that acts on a PR into main/);
  assert.deepEqual(t.read().calls, []);
});

test('an approved decision is evidence once dry-run is already off', () => {
  const s = dogfood();
  delete s.repo_vars.STRSPC_PR_APPROVAL_DRY_RUN;
  s.runs = [{ id: 4, conclusion: 'success', event: 'check_run', log: 'pr-approval pr=8 decision=approved reason=[promotion] ok' }];
  const r = setup(s).run('live');
  assert.equal(r.code, 0, r.out + r.err);
});

test('the merge guard must sit on the App-token step itself', () => {
  const s = dogfood();
  s.files[`${REPO}@develop:.github/workflows/pr-approval.yml`] = CALLER
    .replace("        if: vars.STRSPC_PR_APPROVAL_MERGE == 'true'\n", '')
    .replace('      - uses: SteerSpec/strspc-pr-approval@', "      - if: vars.STRSPC_PR_APPROVAL_MERGE == 'true'\n        uses: SteerSpec/strspc-pr-approval@");
  assert.notEqual(s.files[`${REPO}@develop:.github/workflows/pr-approval.yml`], CALLER);
  const r = setup(s).run('live', '--merge');
  assert.equal(r.code, 1);
  assert.match(r.out, /no actions\/create-github-app-token step `id: app` guarded by/);
});

test('a write that lands but reports an error is restored too', () => {
  const s = dogfood();
  s.applied_then_fail = ['STRSPC_PR_AUTO_APPROVE_RELEASE_AUTHOR'];
  const t = setup(s);
  const r = t.run('live', '--merge', '--apply');
  assert.equal(r.code, 1);
  assert.deepEqual(t.read().repo_vars, dogfood().repo_vars);
  assert.doesNotMatch(r.err, /use rollback/);
});

test('restoring a failed set of an unset variable is quiet about the 404', () => {
  const s = dogfood();
  s.fail_writes = ['STRSPC_PR_APPROVAL_MERGE'];
  const t = setup(s);
  const r = t.run('live', '--merge', '--apply');
  assert.equal(r.code, 1);
  assert.deepEqual(t.read().repo_vars, dogfood().repo_vars);
  assert.doesNotMatch(r.err, /use rollback/);
});

test('a missing caller is not started, even though gh prints a 404 body', () => {
  const s = dogfood();
  delete s.files[`${REPO}@develop:.github/workflows/pr-approval.yml`];
  delete s.repo_vars.STRSPC_PR_APPROVAL_DRY_RUN;
  const r = setup(s).run('status');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /pr-approval caller\s+none on develop/);
  assert.match(r.out, /stage: not started/);
});
