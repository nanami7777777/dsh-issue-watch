import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchCommentPage,
  fetchIssuePage,
  fetchMentionPage,
  mergeSeen,
  renderCommentPrompt,
  renderMentionPrompt,
  renderPrompt,
  selectNewComments,
  selectNewIssues,
  selectNewMentions,
} from '../poll.js';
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

test('renderPrompt names the local checkout so cwd does not matter', () => {
  const text = renderPrompt('read {{path}} for {{repo}}', 'o/r', row(7), '/repos/r');
  assert.equal(text, 'read /repos/r for o/r');
});

test('renderPrompt says so when there is no checkout', () => {
  const text = renderPrompt('path={{path}}', 'o/r', row(7));
  assert.equal(text, 'path=(not checked out locally)');
});

test('renderCommentPrompt reads the issue number out of issue_url', () => {
  const comment = {
    id: 1,
    issue_url: 'https://api.github.com/repos/o/r/issues/1835',
    html_url: 'https://github.com/o/r/issues/1835#issuecomment-1',
    body: 'hi',
    user: { login: 'u' },
  };
  assert.equal(renderCommentPrompt('{{repo}}#{{number}}', 'o/r', comment), 'o/r#1835');
});

test('renderPrompt carries the reply language', () => {
  assert.equal(renderPrompt('lang={{language}}', 'o/r', row(1), '/p', 'Chinese'), 'lang=Chinese');
});

test('renderPrompt falls back when no language is configured', () => {
  assert.match(renderPrompt('lang={{language}}', 'o/r', row(1)), /the language of the issue/);
});

test('resolveConfig rejects an empty repo list', () => {
  assert.throws(() => resolveConfig({ workspacePath: '/tmp' }), /repos/);
});

test('resolveConfig rejects a malformed repo name', () => {
  assert.throws(() => resolveConfig({ repos: ['not-a-repo'], workspacePath: '/tmp' }), /owner\/repo/);
});

test('resolveConfig applies defaults', () => {
  const resolved = resolveConfig({ repos: ['o/r'], workspacePath: '/tmp' });
  assert.equal(resolved.issueIntervalSeconds, 5);
  assert.equal(resolved.commentIntervalSeconds, 30);
  assert.equal(resolved.mentionIntervalSeconds, 60);
  assert.equal(resolved.maxConcurrent, 2);
});

test('resolveConfig refuses an issue interval below the floor', () => {
  assert.throws(
    () => resolveConfig({ repos: ['o/r'], workspacePath: '/tmp', issueIntervalSeconds: 1 }),
    /between 3 and 3600/,
  );
});

const comment = (id, extra = {}) => ({
  id,
  body: 'hi',
  html_url: `https://github.com/o/r/issues/1#issuecomment-${id}`,
  user: { login: 'someone' },
  ...extra,
});

const mention = (id, reason = 'mention') => ({
  id,
  reason,
  updated_at: '2026-12-03T00:00:00Z',
  subject: { title: 'a thread', url: 'https://api.github.com/repos/o/r/issues/1' },
  repository: { full_name: 'o/r' },
});

test('selectNewComments drops ids already handled', () => {
  assert.deepEqual(selectNewComments([comment(1), comment(2)], [1]).map((c) => c.id), [2]);
});

test('selectNewMentions keeps only mentions', () => {
  const rows = [mention('a'), mention('b', 'ci_activity'), mention('c', 'author'), mention('d')];
  assert.deepEqual(selectNewMentions(rows, []).map((n) => n.id), ['a', 'd']);
});

test('selectNewMentions drops ids already handled', () => {
  assert.deepEqual(selectNewMentions([mention('a'), mention('b')], ['a']).map((n) => n.id), ['b']);
});

test('fetchCommentPage builds the repo-wide comment url', async () => {
  let requested;
  const fetchImpl = async (url) => {
    requested = url;
    return new Response(JSON.stringify([comment(5)]), { status: 200, headers: { etag: 'W/"c"' } });
  };

  const page = await fetchCommentPage({ repo: 'o/r', fetchImpl });

  assert.match(requested, /\/repos\/o\/r\/issues\/comments\?sort=created/);
  assert.equal(page.comments.length, 1);
  assert.equal(page.etag, 'W/"c"');
});

test('fetchMentionPage reports 304 without touching the body', async () => {
  const fetchImpl = async () => new Response(null, { status: 304 });
  const page = await fetchMentionPage({ etag: 'W/"m"', fetchImpl });

  assert.equal(page.notModified, true);
  assert.equal(page.etag, 'W/"m"');
});

test('renderCommentPrompt fills the comment body', () => {
  const text = renderCommentPrompt('{{repo}} {{author}} {{body}}', 'o/r', comment(3, { body: 'hi' }));
  assert.equal(text, 'o/r someone hi');
});

test('renderMentionPrompt uses the repository and subject title', () => {
  const text = renderMentionPrompt('{{repo}} / {{body}}', mention('x'));
  assert.equal(text, 'o/r / a thread');
});
