/**
 * End-to-end smoke test without dsh.
 *
 * Runs the real `apply()` against a fake context and a fake GitHub, twice:
 *
 *   1. a live QQ session exists  -> the prompt is followed up on that session
 *   2. none exists               -> a private session is opened, with the
 *                                   default model attached (a create without
 *                                   one dies on the first turn)
 *
 * Nothing here touches the network, GitHub, or a real QQ bot.
 *
 *   node scripts/smoke.mjs
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../index.js';

const QQ_SESSION = 'session-smoke-0001';

const issue = (number, title) => ({
  number,
  title,
  body: `body of ${number}`,
  html_url: `https://github.com/o/r/issues/${number}`,
  user: { login: 'reporter' },
});

const log = {
  info: (msg) => console.log(`    [info] ${msg}`),
  warn: (msg) => console.log(`    [warn] ${msg}`),
  error: (msg) => console.log(`    [error] ${msg}`),
};

/**
 * Run one scenario for two poll rounds and report what happened.
 * @param {{ liveQQ: boolean }} options
 */
async function scenario({ liveQQ, maxConcurrent = 2, jam = false, issuesPerRound = [1] }) {
  const dir = await mkdtemp(join(tmpdir(), 'issue-watch-smoke-'));
  const prefsFile = join(dir, 'model-prefs.json');
  if (liveQQ) {
    await writeFile(prefsFile, JSON.stringify({ sessionIds: { 'qqbot:1906601838:c2c:TESTOPENID': QQ_SESSION } }));
  }

  const delivered = [];
  const created = [];

  const approvalCalls = [];
  const disposers = [];
  const ctx = {
    logger: () => log,
    // Collect the pollers' cleanup so a finished scenario stops polling; a
    // leftover timer would otherwise keep writing to the same console.
    effect: (fn) => {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    get: (name) => {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'stub-provider', model: 'stub-model' }) };
      }
      if (name === 'approval') {
        return { setPolicy: (_agent, policy) => approvalCalls.push(policy) };
      }
      return undefined;
    },
    agents: {
      get: (id) => (liveQQ && id === QQ_SESSION
        ? { id, followup: (msg) => delivered.push(msg) }
        : undefined),
      create: async (options) => {
        const agent = {
          followup: (msg) => delivered.push(msg),
          // A jammed agent never goes idle, so the concurrency cap stays full.
          whenIdle: jam ? () => new Promise(() => {}) : async () => {},
        };
        created.push({ options, agent });
        return { agent, dispose: async () => {} };
      },
    },
  };

  // An empty repo on the first round: the case that breaks a "seen list is
  // empty means first run" heuristic, since the list stays empty until an
  // issue shows up.
  let issueCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/issues/comments') || url.includes('/notifications')) {
      return { status: 304, ok: true, headers: { get: () => null }, json: async () => [] };
    }
    issueCalls += 1;
    const rows = issueCalls === 1
      ? []
      : issuesPerRound.map((n) => issue(n, n === 1 ? 'brand new' : 'second'));
    return {
      status: 200,
      ok: true,
      headers: { get: (name) => (name.toLowerCase() === 'etag' ? `"v${issueCalls}"` : null) },
      json: async () => rows,
    };
  };

  apply(ctx, {
    repos: ['o/r'],
    workspacePath: dir,
    stateFile: join(dir, 'state.json'),
    qqPrefsFile: prefsFile,
    issueIntervalSeconds: 3,
    watchComments: false,
    watchMentions: false,
    maxConcurrent,
    fetchImpl,
    token: 'smoke-token',
  });

  await new Promise((resolve) => setTimeout(resolve, 7000));
  for (const dispose of disposers) dispose();
  const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8').catch(() => '{"repos":{}}'));
  await rm(dir, { recursive: true, force: true });

  const text = delivered.map((msg) => msg.content.map((part) => part.text).join('')).join('\n');
  return { delivered, created, text, approvalCalls, state };
}

let failed = 0;
function check(label, ok) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failed += 1;
}

console.log('scenario 1: a live QQ session exists');
{
  const { delivered, created, text } = await scenario({ liveQQ: true });
  check('the prompt reached the QQ session', delivered.length === 1);
  check('the prompt is about the new issue', text.includes('#1') && text.includes('brand new'));
  check('it was not delivered twice', delivered.length <= 1);
  check('no private session was opened', created.length === 0);
}

console.log('scenario 2: no live QQ session, fall back to a private one');
{
  const { delivered, created, text, approvalCalls } = await scenario({ liveQQ: false });
  check('exactly one private session was opened', created.length === 1);
  check('the private session carries the default model', created[0]?.options.agentOptions?.provider === 'stub-provider');
  check('the private session runs in the checkout', created[0]?.options.meta.cwd !== undefined);
  check('the prompt reached the private session', text.includes('#1') && text.includes('brand new'));
  check('the session was told not to ask for approval', approvalCalls.length === 1 && approvalCalls[0] === 'never');
}

console.log('scenario 3: two issues arrive while the only session slot is busy');
{
  // No QQ peer, so delivery has to open private sessions and the cap applies.
  const { created, state } = await scenario({
    liveQQ: false, maxConcurrent: 1, jam: true, issuesPerRound: [1, 2],
  });
  const seen = state.repos['o/r']?.issue?.seen ?? [];
  check('only one session was opened', created.length === 1);
  check('the picked-up issue is recorded', seen.includes(1));
  check('the skipped issue stays unseen so a later round retries it', !seen.includes(2));
}

process.exit(failed === 0 ? 0 : 1);
