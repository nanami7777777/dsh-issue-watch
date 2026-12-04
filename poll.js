/** GitHub issue polling primitives. Pure functions so they can be tested without a network. */

const PER_PAGE = 30;
const API_ROOT = 'https://api.github.com';

/**
 * Drop pull requests and anything already seen (or older than the feed's floor).
 *
 * The issues endpoint returns PRs as issues: a live sample of `cli/cli` returned
 * 30 rows of which 5 were PRs. Numbers are compared, not timestamps, because the
 * API offers no "created since" filter (`since` filters on updated_at) —
 * `createdAfter` below is a local floor, not a server-side one.
 *
 * @param {object[]} raw rows straight from the API
 * @param {Iterable<number>} seen issue numbers already handled
 * @param {string} [createdAfter] ISO-8601 UTC floor; anything created at or
 *   before it predates this feed and is ignored. Rows without `created_at`
 *   cannot be proven newer, so they are dropped when a floor is set.
 * @returns {object[]} issues that still need work, newest first
 */
export function selectNewIssues(raw, seen, createdAfter) {
  const handled = new Set(seen);
  return raw.filter((row) =>
    row.pull_request === undefined
    && !handled.has(row.number)
    // GitHub renders every timestamp as `YYYY-MM-DDTHH:MM:SSZ`, which orders
    // lexicographically: no parsing, and no clock skew against the API.
    && (createdAfter === undefined || String(row.created_at ?? '') > createdAfter),
  );
}

/**
 * Open+closed, because "open" loses races.
 *
 * `state=open` samples a set an issue can leave before the next poll: on
 * `earendil-works/pi` every issue from 2026-12-03 was opened and closed within
 * 9–11 s (an automation files a PR and closes the issue), so a 5 s poll almost
 * never observed one, and once it closed the page reverted to its previous
 * content — same ETag, so the next round got 304 and learned nothing.
 * `state=all` keeps a closed issue on page 1 until 30 newer rows push it off
 * (about a day on that repo), which turns "catch it within 10 s" into
 * "catch it before it scrolls away".
 *
 * @param {string} repo `owner/name`
 */
export function issueUrl(repo) {
  return `${API_ROOT}/repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=${PER_PAGE}`;
}

/**
 * Fetch one page of issues (open and closed — see `issueUrl`) with a conditional request.
 *
 * Sending `if-none-match` lets GitHub answer 304 when nothing changed, and a 304
 * does not count against the rate limit. The caller owns the retry loop.
 *
 * @param {object} options
 * @param {string} options.repo
 * @param {string} [options.etag] previous ETag, weak form (`W/"..."`) included
 * @param {string} [options.token] without this the limit is 60 requests/hour
 * @param {typeof fetch} [options.fetchImpl] injected for tests
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ status: number, notModified: boolean, issues: object[], etag?: string }>}
 */
export async function fetchIssuePage({ repo, etag, token, fetchImpl = fetch, signal }) {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'dsh-issue-watch',
    'x-github-api-version': '2022-11-28',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (etag) headers['if-none-match'] = etag;

  const response = await fetchImpl(issueUrl(repo), { headers, signal });

  if (response.status === 304) {
    return { status: 304, notModified: true, issues: [], etag };
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw Object.assign(new Error(`GitHub ${repo} responded ${response.status} ${response.statusText} ${body.slice(0, 200)}`.trim()), {
      status: response.status,
      rateLimitReset: response.headers.get('x-ratelimit-reset'),
    });
  }

  const raw = await response.json();
  return {
    status: response.status,
    notModified: false,
    issues: Array.isArray(raw) ? raw : [],
    etag: response.headers.get('etag') ?? etag,
  };
}

/**
 * Merge freshly observed numbers into the seen list, keeping it bounded so the
 * state file does not grow forever.
 *
 * @param {number[]} fresh
 * @param {number[]} previous
 * @param {number} [limit]
 */
export function mergeSeen(fresh, previous, limit = 300) {
  return [...new Set([...fresh, ...previous])].slice(0, limit);
}

function fill(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) =>
    Object.hasOwn(values, key) ? values[key] : match,
  );
}

/**
 * Render the task handed to the agent.
 *
 * The issue body is attacker-controlled text. It is passed through verbatim so
 * the agent sees the real report, and the instruction telling the agent to treat
 * it as data rather than orders lives in the prompt itself.
 *
 * @param {string} template
 * @param {string} repo
 * @param {object} issue
 */
export function renderPrompt(template, repo, issue, localPath, language) {
  return fill(template, {
    repo,
    path: localPath ?? '(not checked out locally)',
    language: language ?? 'the language of the issue',
    number: String(issue.number),
    title: issue.title ?? '',
    url: issue.html_url ?? '',
    author: issue.user?.login ?? 'unknown',
    body: (issue.body ?? '').trim() || '(empty)',
  });
}

/**
 * Repository-wide comments carry `issue_url`, not an issue number, so the number
 * has to be read back out of the URL.
 *
 * @param {string} template @param {string} repo @param {object} comment
 */
export function renderCommentPrompt(template, repo, comment, localPath, language) {
  const fromUrl = String(comment.issue_url ?? '').match(/\/issues\/(\d+)\b/);
  return fill(template, {
    repo,
    path: localPath ?? '(not checked out locally)',
    language: language ?? 'the language of the issue',
    number: String(comment.issueNumber ?? fromUrl?.[1] ?? ''),
    title: comment.issueTitle ?? '',
    url: comment.html_url ?? '',
    author: comment.user?.login ?? 'unknown',
    body: (comment.body ?? '').trim() || '(empty)',
  });
}

/** @param {string} template @param {object} notification */
export function renderMentionPrompt(template, notification, localPath, language) {
  return fill(template, {
    repo: notification.repository?.full_name ?? '',
    path: localPath ?? '(not checked out locally)',
    language: language ?? 'the language of the issue',
    title: notification.subject?.title ?? '',
    url: notification.subject?.url ?? '',
    author: notification.subject?.latest_comment_url ?? '',
    body: (notification.subject?.title ?? '').trim() || '(empty)',
  });
}

/** Shared conditional GET. Returns parsed JSON plus the ETag to carry forward. */
async function conditionalGet(url, { etag, token, fetchImpl = fetch, signal }) {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'dsh-issue-watch',
    'x-github-api-version': '2022-11-28',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (etag) headers['if-none-match'] = etag;

  const response = await fetchImpl(url, { headers, signal });

  if (response.status === 304) return { status: 304, notModified: true, body: [], etag };
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw Object.assign(new Error(`GitHub responded ${response.status} ${response.statusText} ${text.slice(0, 200)}`.trim()), {
      status: response.status,
      rateLimitReset: response.headers.get('x-ratelimit-reset'),
    });
  }

  const body = await response.json();
  return {
    status: response.status,
    notModified: false,
    body: Array.isArray(body) ? body : [],
    etag: response.headers.get('etag') ?? etag,
  };
}

/**
 * Repository-wide comment feed.
 *
 * `/issues/comments` is the only endpoint that returns comments across every
 * issue at once; per-issue fetching would cost one request per issue. It also
 * includes PR conversation comments, but not line-level review comments —那些在
 * `/pulls/comments`, a separate endpoint.
 *
 * @param {object} options
 * @param {string} options.repo
 * @param {string} [options.etag]
 * @param {string} [options.token]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {AbortSignal} [options.signal]
 */
export async function fetchCommentPage({ repo, etag, token, fetchImpl, signal }) {
  const url = `${API_ROOT}/repos/${repo}/issues/comments?sort=created&direction=desc&per_page=100`;
  const result = await conditionalGet(url, { etag, token, fetchImpl, signal });
  return { ...result, issues: undefined, comments: result.body };
}

/**
 * Drop comments already handled, newest first.
 * @param {object[]} raw
 * @param {Iterable<number>} seen comment ids
 */
export function selectNewComments(raw, seen) {
  const handled = new Set(seen);
  return raw.filter((row) => !handled.has(row.id));
}

/**
 * Your notification inbox, filtered to real mentions.
 *
 * This is a per-user inbox, not a repo event stream: it can only answer "was I
 * mentioned", never "was anyone mentioned". One thread yields at most one entry
 * however many times you were pinged inside it, so the payload is a pointer to
 * go read further, not the message itself.
 *
 * @param {object} options
 * @param {string} [options.etag]
 * @param {string} [options.token]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {AbortSignal} [options.signal]
 */
export async function fetchMentionPage({ etag, token, fetchImpl, signal }) {
  const url = `${API_ROOT}/notifications?all=true&per_page=50`;
  const result = await conditionalGet(url, { etag, token, fetchImpl, signal });
  return { ...result, mentions: result.body };
}

/**
 * Keep only reasons that mean someone addressed you.
 *
 * A live inbox of 20 entries was 9 `ci_activity`, 6 `author` and 5 `mention`;
 * forwarding everything would bury the signal.
 *
 * @param {object[]} raw
 * @param {Iterable<string>} seen notification ids
 */
export function selectNewMentions(raw, seen) {
  const handled = new Set(seen);
  return raw.filter((row) => row.reason === 'mention' && !handled.has(row.id));
}

/**
 * Numbers of the items *you* opened in a repo: `/issues` with `creator` is the
 * one endpoint that filters server-side, and it returns pull requests as issues
 * (they are flagged with `pull_request`), so one request covers both.
 *
 * @param {string} repo @param {string} login
 */
export function myOpenItemsUrl(repo, login) {
  return `${API_ROOT}/repos/${repo}/issues?creator=${encodeURIComponent(login)}&state=open&per_page=100`;
}

/**
 * One page of the items you opened. Conditional like the rest: a 304 means the
 * set is unchanged and the caller keeps the numbers it already has.
 *
 * @param {object} options
 * @param {string} options.repo
 * @param {string} options.login
 * @param {string} [options.etag]
 * @param {string} [options.token]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {AbortSignal} [options.signal]
 */
export async function fetchMyItemsPage({ repo, login, etag, token, fetchImpl, signal }) {
  const result = await conditionalGet(myOpenItemsUrl(repo, login), { etag, token, fetchImpl, signal });
  return { ...result, items: result.body };
}

/**
 * Line-level review comments on pull requests.
 *
 * `/pulls/comments` is a separate feed from `/issues/comments`: a review that
 * asks for a change on line 42 never appears in the issue-comment stream, so
 * watching only that stream misses the comments that actually block a merge.
 *
 * @param {object} options
 * @param {string} options.repo
 * @param {string} [options.etag]
 * @param {string} [options.token]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {AbortSignal} [options.signal]
 */
export async function fetchReviewCommentPage({ repo, etag, token, fetchImpl, signal }) {
  const url = `${API_ROOT}/repos/${repo}/pulls/comments?sort=created&direction=desc&per_page=100`;
  const result = await conditionalGet(url, { etag, token, fetchImpl, signal });
  return { ...result, comments: result.body };
}

/**
 * The issue/PR number a comment hangs off, from either feed's URL.
 *
 * `issue_url` is `.../issues/12`, `pull_request_url` is `.../pulls/12`, and a
 * review comment may carry only `html_url` (`.../pull/12#discussion_r9`). The
 * number is the same in all three because PRs and issues share a numbering
 * sequence.
 *
 * @param {object} comment
 * @returns {number|null}
 */
export function commentItemNumber(comment) {
  for (const value of [comment?.issue_url, comment?.pull_request_url, comment?.html_url]) {
    const match = String(value ?? '').match(/\/(?:issues|pulls|pull)\/(\d+)\b/);
    if (match) return Number(match[1]);
  }
  return null;
}

/**
 * Keep comments that landed on an item you opened, and that you did not write.
 *
 * The repo-wide feeds cannot filter by author or by which items are yours, so
 * every comment in the repository arrives and this is the only place the noise
 * gets cut: a thread you never touched is not your conversation. Your own
 * comments are dropped too — an agent that replies on your behalf must not
 * wake itself up with its own answer.
 *
 * `@mentions` are deliberately not accepted here: the notification inbox
 * already delivers them with the thread context, and accepting them in both
 * places would post the same ping twice.
 *
 * @param {object[]} raw
 * @param {Iterable<number>} mine item numbers you opened
 * @param {object} [options]
 * @param {string} [options.login] your login, to drop your own comments
 * @returns {object[]}
 */
export function selectCommentsOnMine(raw, mine, { login } = {}) {
  const ours = new Set(mine);
  if (ours.size === 0) return [];
  const me = login ? String(login).toLowerCase() : null;
  return raw.filter((comment) => {
    if (me && String(comment?.user?.login ?? '').toLowerCase() === me) return false;
    const number = commentItemNumber(comment);
    return number !== null && ours.has(number);
  });
}

/** HTTP statuses worth a second attempt; 4xx (including 403 rate limits) are not. */
const RETRYABLE_STATUSES = new Set([500, 502, 503, 504]);
/** Socket-level failures that are usually a short network blip. */
const RETRYABLE_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN']);

/** Whether a failed request is worth retrying after a short delay. */
export function isTransientError(error) {
  if (typeof error?.status === 'number') return RETRYABLE_STATUSES.has(error.status);
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return true;
  return RETRYABLE_CODES.has(error?.code);
}

/**
 * Run one request, retrying transient failures with exponential backoff.
 *
 * Every attempt gets a fresh timeout signal, so a request that timed out can
 * be retried rather than starting with an already-expired signal.
 *
 * @param {(signal: AbortSignal) => Promise<any>} operation
 * @param {object} [options]
 * @param {number} [options.attempts] total tries, including the first
 * @param {number} [options.delayMs] base backoff; doubles each retry
 * @param {number} [options.timeoutMs] per-attempt timeout
 * @param {AbortSignal} [options.signal] external cancellation, if any
 */
export async function withRetry(operation, { attempts = 2, delayMs = 250, timeoutMs = 20000, signal } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      return await operation(signal === undefined ? timeout : AbortSignal.any([signal, timeout]));
    } catch (error) {
      lastError = error;
      if (attempt + 1 >= attempts || !isTransientError(error)) throw error;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs * 2 ** attempt));
      }
    }
  }
  throw lastError;
}
