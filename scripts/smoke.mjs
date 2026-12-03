/**
 * End-to-end smoke test without dsh.
 *
 * Runs the real `apply()` against a fake context and a fake GitHub, proving the
 * full path: poll -> detect a new issue -> hand the prompt to the live QQ
 * session. Nothing here touches the network, GitHub, or a real QQ bot.
 *
 *   node scripts/smoke.mjs
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';

const dir = await mkdtemp(join(tmpdir(), 'issue-watch-smoke-'));
const stateFile = join(dir, 'state.json');
const prefsFile = join(dir, 'model-prefs.json');
const qqSessionId = 'session-smoke-0001';

await writeFile(
  prefsFile,
  JSON.stringify({ sessionIds: { 'qqbot:1906601838:c2c:TESTOPENID': qqSessionId } }),
);

const delivered = [];
const created = [];

const ctx = {
  logger: () => ({
    info: (msg) => console.log(`  [info] ${msg}`),
    warn: (msg) => console.log(`  [warn] ${msg}`),
    error: (msg) => console.log(`  [error] ${msg}`),
  }),
  effect(fn) {
    const dispose = fn();
    return dispose;
  },
  agents: {
    // Only the QQ session is live; anything else must not be reused.
    get: (id) => (id === qqSessionId
      ? { id, followup: (msg) => delivered.push(msg) }
      : undefined),
    create: async (options) => {
      created.push(options);
      return { agent: { followup: () => {} }, dispose: async () => {} };
    },
  },
};

const issue = (number, title) => ({
  number,
  title,
  body: `body of ${number}`,
  html_url: `https://github.com/o/r/issues/${number}`,
  user: { login: 'reporter' },
});

// The repo starts empty — the case that breaks a "seen list is empty means
// first run" heuristic, since the seen list stays empty until an issue appears.
let issueCalls = 0;
const fetchImpl = async (url) => {
  if (url.includes('/issues/comments') || url.includes('/notifications')) {
    return { status: 304, ok: true, headers: { get: () => null }, json: async () => [] };
  }
  issueCalls += 1;
  const rows = issueCalls === 1 ? [] : [issue(1, 'brand new')];
  return {
    status: 200,
    ok: true,
    headers: { get: (name) => (name.toLowerCase() === 'etag' ? `"v${issueCalls}"` : null) },
    json: async () => rows,
  };
};

console.log('smoke: starting a 2-round run');
apply(ctx, {
  repos: ['o/r'],
  workspacePath: dir,
  stateFile,
  qqPrefsFile: prefsFile,
  issueIntervalSeconds: 3,
  watchComments: false,
  watchMentions: false,
  fetchImpl,
  token: 'smoke-token',
});

await new Promise((resolve) => setTimeout(resolve, 7000));

await rm(dir, { recursive: true, force: true });

const text = delivered.map((msg) => msg.content.map((part) => part.text).join('')).join('\n');

const checks = [
  ['a prompt reached the QQ session', delivered.length === 1],
  ['the prompt is about the new issue', text.includes('#1') && text.includes('brand new')],
  ['an unchanged round is not delivered twice', delivered.length <= 1],
  ['no private session was opened', created.length === 0],
];

let failed = 0;
for (const [label, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failed += 1;
}
process.exit(failed === 0 ? 0 : 1);
