import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_TEMPLATE, resolveConfig } from '../index.js';
import { renderPrompt } from '../poll.js';
import { readQQPrefs, selectQQSessionIds } from '../qq.js';

const prefs = {
  sessionIds: {
    'qqbot:1906601838:c2c:B2CB3FC2E6FC2FDE12883B5494546B5D': 'session-11d407f1',
    'qqbot:1906601838:group:AAAA': 'session-22e',
    'qqbot:9999:c2c:OTHER': 'session-33f',
  },
};

test('selectQQSessionIds reads every bound peer', () => {
  assert.deepEqual(selectQQSessionIds(prefs), ['session-11d407f1', 'session-22e', 'session-33f']);
});

test('selectQQSessionIds scopes by appId so a second bot cannot steal routing', () => {
  assert.deepEqual(
    selectQQSessionIds(prefs, { appId: '1906601838' }),
    ['session-11d407f1', 'session-22e'],
  );
});

test('an explicit session id wins over the file contents', () => {
  assert.deepEqual(selectQQSessionIds(prefs, { sessionId: 'session-manual' }), ['session-manual']);
});

test('selectQQSessionIds tolerates a missing or hostile prefs file', () => {
  assert.deepEqual(selectQQSessionIds({}), []);
  assert.deepEqual(selectQQSessionIds(undefined), []);
  assert.deepEqual(selectQQSessionIds({ sessionIds: 'nope' }), []);
  assert.deepEqual(selectQQSessionIds({ sessionIds: { k: 42, j: '' } }), []);
});

test('readQQPrefs returns an empty object when the file is absent or corrupt', async () => {
  assert.deepEqual(await readQQPrefs('/nonexistent/model-prefs.json'), {});
  const corrupt = new URL('./fixtures/corrupt-prefs.json', import.meta.url).pathname;
  assert.deepEqual(await readQQPrefs(corrupt), {});
});

test('resolveConfig defaults to QQ delivery and queues instead of a private session', () => {
  const resolved = resolveConfig({ repos: ['o/r'], workspacePath: '/tmp' });
  assert.equal(resolved.deliverToQQ, true);
  // A private session cannot claim the issue or read the checkout, so parking
  // the item is the correct default; see the note in resolveConfig.
  assert.equal(resolved.fallbackLocalSession, false);
  assert.equal(resolved.qqSessionId, undefined);
  assert.match(resolved.qqPrefsFile, /\.dsh-qqbot\/model-prefs\.json$/);
});

test('resolveConfig keeps the private-session opt-in working', () => {
  const resolved = resolveConfig({ repos: ['o/r'], workspacePath: '/tmp', fallbackLocalSession: true });
  assert.equal(resolved.fallbackLocalSession, true);
});

test('resolveConfig accepts a per-repo checkout', () => {
  const resolved = resolveConfig({
    repos: ['a/b', { repo: 'c/d', path: '/repos/d' }],
    workspacePath: '/repos/shared',
  });
  assert.deepEqual(resolved.repos, ['a/b', 'c/d']);
  assert.deepEqual(resolved.repoPaths, { 'c/d': '/repos/d' });
});

test('resolveConfig needs a checkout for every repo', () => {
  assert.throws(() => resolveConfig({ repos: ['a/b'] }), /no local checkout for a\/b/);
});

test('resolveConfig rejects duplicate repos', () => {
  assert.throws(
    () => resolveConfig({ repos: [{ repo: 'a/b', path: '/x' }, { repo: 'a/b', path: '/y' }] }),
    /duplicate repo/,
  );
});

test('resolveConfig rejects a malformed repo object', () => {
  assert.throws(() => resolveConfig({ repos: [{ path: '/x' }] }), /invalid repo/);
  assert.throws(
    () => resolveConfig({ repos: [{ repo: 'a/b', path: '' }] }),
    /non-empty absolute path/,
  );
});

test('resolveConfig defaults to an unattended approval stance', () => {
  const resolved = resolveConfig({ repos: ['o/r'], workspacePath: '/tmp' });
  assert.equal(resolved.approvalPolicy, 'never');
});

test('resolveConfig rejects an unknown approval policy', () => {
  assert.throws(
    () => resolveConfig({ repos: ['o/r'], workspacePath: '/tmp', approvalPolicy: 'auto' }),
    /approvalPolicy/,
  );
});

test('resolveConfig rejects an empty qqSessionId', () => {
  assert.throws(
    () => resolveConfig({ repos: ['o/r'], workspacePath: '/tmp', qqSessionId: '' }),
    /qqSessionId/,
  );
});

test('the issue prompt claims on GitHub before reading code', () => {
  const claim = DEFAULT_TEMPLATE.indexOf('gh issue comment');
  const read = DEFAULT_TEMPLATE.indexOf('然后再开始读代码');
  assert.ok(claim > 0, 'the claim step is missing');
  assert.ok(read > claim, 'reading code must come after claiming');

  const rendered = renderPrompt(
    DEFAULT_TEMPLATE,
    'o/r',
    { number: 7, title: 't', body: 'b' },
    '/p',
    'Chinese',
  );
  assert.match(rendered, /gh issue comment 7 -R o\/r --body "\/assign"/);
});
