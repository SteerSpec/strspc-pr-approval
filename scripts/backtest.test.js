// SPDX-License-Identifier: Apache-2.0
// Tests scripts/backtest.js: the local policy loader routes a remote extends to
// GitHub (a stub here) and everything local to disk.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs, readOnly, loadLocalPolicy } = require('./backtest.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const REMOTE = 'github://Acme/presets@v1/presets/steerspec.yml';

const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });

// A GitHub client that knows the given refs and serves every repository's
// files from this checkout, recording every call.
function stubGithub(refs) {
  const calls = [];
  return {
    calls,
    rest: {
      repos: {
        getContent: async (args) => {
          calls.push(['getContent', args]);
          const abs = path.join(REPO_ROOT, args.path);
          if (!fs.existsSync(abs)) throw notFound();
          const content = fs.readFileSync(abs);
          return { data: { type: 'file', size: content.length, encoding: 'base64', content: content.toString('base64') } };
        },
      },
      git: {
        getRef: async (args) => {
          calls.push(['getRef', args]);
          if (!refs.includes(args.ref)) throw notFound();
          return { data: {} };
        },
      },
    },
  };
}

function rootExtending(source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backtest-'));
  const file = path.join(dir, 'policy.yml');
  fs.writeFileSync(file, `version: 1\nextends:\n  - ${source}\n`);
  return { dir, file };
}

test('a remote extends pinned to a tag is read from GitHub at that tag', async () => {
  const { dir, file } = rootExtending(REMOTE);
  const github = stubGithub(['tags/v1']);
  const loaded = await loadLocalPolicy(file, github, { repoRoot: dir });
  assert.ok(loaded.policies.some((p) => p.id === 'promotion'));
  assert.ok(loaded.files.includes('acme/presets@v1/presets/steerspec.yml'));
  const reads = github.calls.filter(([m]) => m === 'getContent').map(([, a]) => a);
  assert.ok(reads.length > 0);
  for (const a of reads) assert.deepEqual([a.owner, a.repo, a.ref], ['Acme', 'presets', 'v1']);
  // The remote file's relative realm is read from the same repository and tag.
  assert.ok(reads.some((a) => a.path.startsWith('rules/')));
});

test('a remote extends of a repository named local/local is still read from GitHub', async () => {
  const { dir, file } = rootExtending('github://local/local@v1/presets/steerspec.yml');
  const github = stubGithub(['tags/v1']);
  await loadLocalPolicy(file, github, { repoRoot: dir });
  const reads = github.calls.filter(([m]) => m === 'getContent').map(([, a]) => a);
  assert.ok(reads.length > 0);
  for (const a of reads) assert.deepEqual([a.owner, a.repo, a.ref], ['local', 'local', 'v1']);
});

test('a remote extends pinned to a branch is refused', async () => {
  const { dir, file } = rootExtending(REMOTE);
  await assert.rejects(loadLocalPolicy(file, stubGithub(['heads/v1', 'tags/v1']), { repoRoot: dir }),
    /Acme\/presets@v1 names a branch/);
});

test('a remote extends pinned to an unknown ref is refused', async () => {
  const { dir, file } = rootExtending(REMOTE);
  await assert.rejects(loadLocalPolicy(file, stubGithub([]), { repoRoot: dir }),
    /Acme\/presets@v1 is neither a tag nor a full commit SHA/);
});

test('a local policy and its relative realm are read from disk only', async () => {
  const github = stubGithub([]);
  const loaded = await loadLocalPolicy(path.join(REPO_ROOT, 'presets/steerspec.yml'), github);
  assert.ok(loaded.policies.some((p) => p.id === 'promotion'));
  assert.deepEqual(github.calls, []);
});

test('a local realm\'s remote dependency is read from GitHub at its pinned tag', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backtest-'));
  fs.mkdirSync(path.join(dir, 'rules'));
  fs.writeFileSync(path.join(dir, 'policy.yml'), [
    'version: 1',
    'realm: ./rules',
    'policies:',
    '  - id: promotion',
    '    kind: promotion',
    '    rules: [APPROVE-005, dev.steerspec.core:RUL-004]',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'rules/realm.json'), JSON.stringify({
    realm: { id: 'dev.example.app' },
    dependencies: [{ realm_id: 'dev.steerspec.core', source: 'github://Acme/rules@v1/rules/core' }],
  }));
  fs.writeFileSync(path.join(dir, 'rules/APPROVE.json'), JSON.stringify({ rules: [{ id: 'APPROVE-005', state: 'D' }] }));
  const remote = JSON.stringify({ rules: [{ id: 'RUL-004', state: 'I' }] });
  const calls = [];
  const github = {
    rest: {
      repos: {
        getContent: async (args) => {
          calls.push(`${args.owner}/${args.repo}@${args.ref}/${args.path}`);
          if (args.path !== 'rules/core/RUL.json') throw notFound();
          return { data: { type: 'file', size: remote.length, encoding: 'utf8', content: remote } };
        },
      },
      git: { getRef: async ({ ref }) => { if (ref !== 'tags/v1') throw notFound(); return { data: {} }; } },
    },
  };
  const loaded = await loadLocalPolicy(path.join(dir, 'policy.yml'), github, { repoRoot: dir });
  assert.deepEqual(loaded.policies[0].rules, ['APPROVE-005', 'dev.steerspec.core:RUL-004']);
  assert.deepEqual(calls, ['Acme/rules@v1/rules/core/RUL.json']);
});

test('a missing local policy loads as nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backtest-'));
  assert.equal(await loadLocalPolicy(path.join(dir, 'none.yml'), stubGithub([]), { repoRoot: dir }), null);
});

test('parseArgs reads the flags and requires --repo', () => {
  assert.deepEqual(parseArgs(['--repo', 'Acme/widget', '--pr', '7', '--json']),
    { since: null, limit: 200, policy: 'presets/steerspec.yml', botLogin: 'cnslr-bt', json: true, pr: 7, repo: 'Acme/widget' });
  assert.throws(() => parseArgs([]), /--repo Owner\/repo is required/);
  assert.throws(() => parseArgs(['--nope']), /unknown argument --nope/);
});

test('readOnly refuses writes and GraphQL mutations', () => {
  let hook;
  readOnly({ hook: { before: (_name, fn) => { hook = fn; } } });
  assert.doesNotThrow(() => hook({ method: 'GET', url: '/repos/a/b' }));
  assert.doesNotThrow(() => hook({ method: 'POST', url: 'https://api.github.com/graphql', query: 'query { viewer { login } }' }));
  assert.throws(() => hook({ method: 'POST', url: '/repos/a/b/pulls/1/reviews' }), /refused POST/);
  assert.throws(() => hook({ method: 'POST', url: 'https://api.github.com/graphql', query: 'mutation { x }' }), /refused a GraphQL mutation/);
});
