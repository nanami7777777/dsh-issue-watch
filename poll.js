/** GitHub issue polling primitives. Pure functions so they can be tested without a network. */

const PER_PAGE = 30;
const API_ROOT = 'https://api.github.com';

/**
 * Drop pull requests and anything already seen.
 *
 * The issues endpoint returns PRs as issues: a live sample of `cli/cli` returned
 * 30 rows of which 5 were PRs. Numbers are compared, not timestamps, because the
 * API offers no "created since" filter (`since` filters on updated_at).
 *
 * @param {object[]} raw rows straight from the API
 * @param {Iterable<number>} seen issue numbers already handled
 * @returns {object[]} issues that still need work, newest first
 */
export function selectNewIssues(raw, seen) {
  const handled = new Set(seen);
  return raw.filter((row) => row.pull_request === undefined && !handled.has(row.number));
}

/** @param {string} repo `owner/name` */
export function issueUrl(repo) {
  return `${API_ROOT}/repos/${repo}/issues?state=open&sort=created&direction=desc&per_page=${PER_PAGE}`;
}

/**
 * Fetch one page of open issues with a conditional request.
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
export function renderPrompt(template, repo, issue) {
  const values = {
    repo,
    number: String(issue.number),
    title: issue.title ?? '',
    url: issue.html_url ?? '',
    author: issue.user?.login ?? 'unknown',
    body: (issue.body ?? '').trim() || '(empty)',
  };
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) =>
    Object.hasOwn(values, key) ? values[key] : match,
  );
}
