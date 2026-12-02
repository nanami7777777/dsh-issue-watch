import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchIssuePage, mergeSeen, renderPrompt, selectNewIssues } from '../poll.js';
import { resolveConfig } from '../index.js';

const row = (number, extra = {}) => ({
  number,
  title: `issue ${number}`,
  body: 'body',
  html_url: `https://github.com/o/r/issues/${number}`,
  user: { login: 'someone' },
  ...extra,
});

test('selectNewIssues drops pull requests', () => {
  const rows = [row(1), row(2, { pull_request: { url: 'x' } }), row(3)];
  assert.deepEqual(selectNewIssues(rows, []).map((i) => i.number), [1, 3]);
});

test('selectNewIssues drops numbers already handled', () => {
  assert.deepEqual(selectNewIssues([row(1), row(2)], [1]).map((i) => i.number), [2]);
});

test('fetchIssuePage sends a conditional request and reports 304', async () => {
  let sentHeaders;
  const fetchImpl = async (_url, init) => {
    sentHeaders = init.headers;
    return new Response(null, { status: 304 });
  };

  const page = await fetchIssuePage({ repo: 'o/r', etag: 'W/"abc"', token: 't', fetchImpl });

  assert.equal(sentHeaders['if-none-match'], 'W/"abc"');
  assert.equal(sentHeaders.authorization, 'Bearer t');
  assert.equal(page.notModified, true);
  assert.equal(page.etag, 'W/"abc"');
});

test('fetchIssuePage returns the new etag and parsed rows', async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify([row(7)]), { status: 200, headers: { etag: 'W/"new"' } });

  const page = await fetchIssuePage({ repo: 'o/r', fetchImpl });

  assert.equal(page.notModified, false);
  assert.equal(page.etag, 'W/"new"');
  assert.equal(page.issues.length, 1);
});

test('fetchIssuePage throws with the status attached on 403', async () => {
  const fetchImpl = async () =>
    new Response('rate limited', { status: 403, headers: { 'x-ratelimit-reset': '123' } });

  await assert.rejects(
    () => fetchIssuePage({ repo: 'o/r', fetchImpl }),
    (error) => error.status === 403 && error.rateLimitReset === '123',
  );
});

test('mergeSeen keeps newest first and drops duplicates', () => {
  assert.deepEqual(mergeSeen([3, 2], [2, 1]), [3, 2, 1]);
  assert.deepEqual(mergeSeen([5], [], 2), [5]);
});

test('renderPrompt substitutes known keys and leaves unknown ones alone', () => {
  const text = renderPrompt('{{repo}}#{{number}} {{title}} {{nope}}', 'o/r', row(9));
  assert.equal(text, 'o/r#9 issue 9 {{nope}}');
});

test('renderPrompt marks an empty body instead of leaving a blank block', () => {
  assert.match(renderPrompt('{{body}}', 'o/r', row(1, { body: '   ' })), /\(empty\)/);
});

test('resolveConfig rejects an empty repo list', () => {
  assert.throws(() => resolveConfig({ workspacePath: '/tmp' }), /repos/);
});

test('resolveConfig rejects a malformed repo name', () => {
  assert.throws(() => resolveConfig({ repos: ['not-a-repo'], workspacePath: '/tmp' }), /owner\/repo/);
});

test('resolveConfig applies defaults', () => {
  const resolved = resolveConfig({ repos: ['o/r'], workspacePath: '/tmp' });
  assert.equal(resolved.intervalSeconds, 60);
  assert.equal(resolved.maxConcurrent, 2);
});
