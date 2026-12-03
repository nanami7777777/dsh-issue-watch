import assert from 'node:assert/strict';
import test from 'node:test';
import {
  commentItemNumber,
  fetchCommentPage,
  fetchIssuePage,
  fetchMentionPage,
  fetchMyItemsPage,
  fetchReviewCommentPage,
  issueUrl,
  mergeSeen,
  myOpenItemsUrl,
  renderCommentPrompt,
  renderMentionPrompt,
  renderPrompt,
  selectCommentsOnMine,
  selectNewComments,
  selectNewIssues,
  selectNewMentions,
  isTransientError,
  withRetry,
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

test('selectNewIssues keeps an issue that was closed before the next poll', () => {
  // `earendil-works/pi` closes issues 9-11 s after opening them, so the feed
  // reads `state=all`; a closed row is still news if it is new news.
  const rows = [row(7, { state: 'closed', created_at: '2026-12-03T07:54:24Z' })];
  assert.deepEqual(
    selectNewIssues(rows, [], '2026-12-03T00:00:00Z').map((i) => i.number), [7]);
});

test('selectNewIssues drops anything at or before the feed floor', () => {
  const rows = [
    row(1, { created_at: '2026-11-24T10:00:00Z' }),
    row(2, { created_at: '2026-12-03T00:00:00Z' }),
    row(3, { created_at: '2026-12-03T00:00:01Z' }),
  ];
  assert.deepEqual(
    selectNewIssues(rows, [], '2026-12-03T00:00:00Z').map((i) => i.number), [3]);
});

test('selectNewIssues refuses a row whose age it cannot prove', () => {
  const rows = [row(1)];
  assert.deepEqual(selectNewIssues(rows, [], '2026-12-03T00:00:00Z'), []);
  assert.deepEqual(selectNewIssues(rows, []).map((i) => i.number), [1]);
});

test('the issue feed reads closed rows too', () => {
  // `state=open` is a race: the row is gone before the next 5 s tick, and the
  // page reverts to its old ETag so the poll learns nothing.
  assert.match(issueUrl('o/r'), /[?&]state=all(&|$)/);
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

test('selectCommentsOnMine keeps only comments on my own items', () => {
  const raw = [
    comment(1, { issue_url: 'https://api.github.com/repos/o/r/issues/7' }),
    comment(2, { issue_url: 'https://api.github.com/repos/o/r/issues/9' }),
  ];
  assert.deepEqual(selectCommentsOnMine(raw, [7], {}).map((c) => c.id), [1]);
});

test('selectCommentsOnMine drops comments I wrote myself', () => {
  const raw = [
    comment(1, { issue_url: 'https://api.github.com/repos/o/r/issues/7', user: { login: 'nanami7777777' } }),
    comment(2, { issue_url: 'https://api.github.com/repos/o/r/issues/7', user: { login: 'reviewer' } }),
  ];
  // An agent replying on my behalf must not wake itself up with its own answer.
  assert.deepEqual(selectCommentsOnMine(raw, [7], { login: 'nanami7777777' }).map((c) => c.id), [2]);
});

test('selectCommentsOnMine is case-insensitive about the login', () => {
  const raw = [comment(1, { issue_url: 'https://api.github.com/repos/o/r/issues/7', user: { login: 'Nanami7777777' } })];
  assert.deepEqual(selectCommentsOnMine(raw, [7], { login: 'nanami7777777' }), []);
});

test('selectCommentsOnMine delivers nothing when I have no open items', () => {
  const raw = [comment(1, { issue_url: 'https://api.github.com/repos/o/r/issues/7' })];
  assert.deepEqual(selectCommentsOnMine(raw, [], {}), []);
});

test('selectCommentsOnMine still accepts review comments on my PR', () => {
  const raw = [{ id: 4, body: 'nit', pull_request_url: 'https://api.github.com/repos/o/r/pulls/12' }];
  assert.deepEqual(selectCommentsOnMine(raw, [12], {}).map((c) => c.id), [4]);
});

test('commentItemNumber reads both feeds and the html-only form', () => {
  assert.equal(commentItemNumber({ issue_url: 'https://api.github.com/repos/o/r/issues/12' }), 12);
  assert.equal(commentItemNumber({ pull_request_url: 'https://api.github.com/repos/o/r/pulls/13' }), 13);
  assert.equal(commentItemNumber({ html_url: 'https://github.com/o/r/pull/14#discussion_r9' }), 14);
  assert.equal(commentItemNumber({}), null);
});

test('myOpenItemsUrl asks GitHub for my items only', () => {
  // Server-side filtering is the point: the repo-wide feeds cannot be narrowed.
  assert.equal(
    myOpenItemsUrl('o/r', 'nanami7777777'),
    'https://api.github.com/repos/o/r/issues?creator=nanami7777777&state=open&per_page=100',
  );
});

test('fetchMyItemsPage carries the etag and reports 304', async () => {
  let sent;
  const fetchImpl = async (_url, options) => {
    sent = options.headers['if-none-match'];
    return new Response(null, { status: 304 });
  };
  const page = await fetchMyItemsPage({ repo: 'o/r', login: 'me', etag: 'W/"m"', fetchImpl });
  assert.equal(sent, 'W/"m"');
  assert.equal(page.notModified, true);
  assert.deepEqual(page.items, []);
});

test('fetchReviewCommentPage hits the review-comment feed', async () => {
  let requested;
  const fetchImpl = async (url) => {
    requested = url;
    return new Response(JSON.stringify([{ id: 9, pull_request_url: 'https://api.github.com/repos/o/r/pulls/3' }]), {
      status: 200,
      headers: { etag: 'W/"r"' },
    });
  };
  const page = await fetchReviewCommentPage({ repo: 'o/r', fetchImpl });
  assert.match(requested, /\/repos\/o\/r\/pulls\/comments\?sort=created/);
  assert.equal(page.comments.length, 1);
});

test('isTransientError retries 5xx and timeouts, not 4xx', () => {
  assert.equal(isTransientError(Object.assign(new Error('boom'), { status: 503 })), true);
  assert.equal(isTransientError(Object.assign(new Error('nope'), { status: 403 })), false);
  assert.equal(isTransientError(Object.assign(new Error('nope'), { status: 404 })), false);
  assert.equal(isTransientError(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), true);
  assert.equal(isTransientError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })), true);
});

test('withRetry retries a transient failure and returns the next result', async () => {
  let calls = 0;
  const result = await withRetry(async () => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('bad gateway'), { status: 502 });
    return 'ok';
  }, { delayMs: 0 });

  assert.equal(result, 'ok');
  assert.equal(calls, 2);
});

test('withRetry does not retry a permanent failure', async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(async () => {
      calls += 1;
      throw Object.assign(new Error('forbidden'), { status: 403 });
    }, { delayMs: 0 }),
    /forbidden/,
  );
  assert.equal(calls, 1);
});

test('withRetry stops after the attempt budget', async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(async () => {
      calls += 1;
      throw Object.assign(new Error('still down'), { status: 500 });
    }, { attempts: 3, delayMs: 0 }),
    /still down/,
  );
  assert.equal(calls, 3);
});

test('withRetry gives each attempt a fresh timeout signal', async () => {
  const signals = [];
  await withRetry(async (signal) => {
    signals.push(signal);
    if (signals.length === 1) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    return 'ok';
  }, { delayMs: 0 });

  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], signals[1]);
  assert.equal(signals[1].aborted, false);
});
