/**
 * End-to-end smoke test without dsh.
 *
 * Runs the real `apply()` against a fake context and a fake GitHub:
 *
 *   1. a live QQ session exists  -> the prompt is followed up on that session
 *   2. none exists, fallback on  -> a private session is opened, with the
 *                                   default model attached (a create without
 *                                   one dies on the first turn)
 *   3. concurrency cap hit       -> the skipped issue stays unseen
 *   4. none exists, fallback off -> the item is queued, written to disk, and
 *                                   delivered once the session wakes up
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
 * @param {{ liveQQ: boolean, wakeAfterMs?: number, seed?: object }} options
 */
async function scenario({
  liveQQ,
  maxConcurrent = 2,
  jam = false,
  issuesPerRound = [1],
  fallbackLocalSession = false,
  wakeAfterMs,
  seed,
}) {
  const dir = await mkdtemp(join(tmpdir(), 'issue-watch-smoke-'));
  const prefsFile = join(dir, 'model-prefs.json');
  const stateFile = join(dir, 'state.json');
  if (liveQQ) {
    await writeFile(prefsFile, JSON.stringify({ sessionIds: { 'qqbot:1906601838:c2c:TESTOPENID': QQ_SESSION } }));
  }
  // A file left behind by the previous process: the reload case.
  if (seed !== undefined) await writeFile(stateFile, JSON.stringify(seed));

  // `wakeAfterMs` models the real sequence: nothing is listening, the user
  // messages the bot, and qqbot records the binding and registers the session
  // a moment later.
  const qq = { live: liveQQ };
  if (wakeAfterMs !== undefined) {
    setTimeout(() => {
      void writeFile(prefsFile, JSON.stringify({ sessionIds: { 'qqbot:1906601838:c2c:TESTOPENID': QQ_SESSION } }))
        .then(() => {
          qq.live = true;
        });
    }, wakeAfterMs);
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
      get: (id) => (qq.live && id === QQ_SESSION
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
    stateFile,
    qqPrefsFile: prefsFile,
    issueIntervalSeconds: 3,
    watchComments: false,
    watchMentions: false,
    maxConcurrent,
    fallbackLocalSession,
    fetchImpl,
    token: 'smoke-token',
  });

  await new Promise((resolve) => setTimeout(resolve, 7000));
  for (const dispose of disposers) dispose();
  const state = JSON.parse(await readFile(stateFile, 'utf8').catch(() => '{"repos":{}}'));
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
  const { delivered, created, text, approvalCalls } = await scenario({ liveQQ: false, fallbackLocalSession: true });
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
    liveQQ: false, maxConcurrent: 1, jam: true, issuesPerRound: [1, 2], fallbackLocalSession: true,
  });
  const seen = state.repos['o/r']?.issue?.seen ?? [];
  check('only one session was opened', created.length === 1);
  check('the picked-up issue is recorded', seen.includes(1));
  check('the skipped issue stays unseen so a later round retries it', !seen.includes(2));
}

console.log('scenario 4: no live QQ session, the item is queued and flushed once the session wakes');
{
  // The default posture: no private session at all. Round 1 (0s) primes,
  // round 2 (3s) queues #1 because no peer is awake, the session comes alive at
  // 4.2s, round 3 (6s) drains the queue.
  const { delivered, created, text, state } = await scenario({
    liveQQ: false, wakeAfterMs: 4200, issuesPerRound: [1],
  });
  check('no private session was opened', created.length === 0);
  check('the prompt reached the QQ session after it woke', delivered.length === 1);
  check('the flushed prompt is about the new issue', text.includes('#1') && text.includes('brand new'));
  check('the queue was left empty on disk', (state.pending ?? []).length === 0);
  check('the queued issue is recorded as seen', (state.repos['o/r']?.issue?.seen ?? []).includes(1));
}

console.log('scenario 5: a reloaded process picks the queue back up from disk');
{
  // What a hot reload leaves behind: the queue is on disk, the session is live
  // again, and no poll round has fired yet. The first drain must not need a
  // fresh issue to arrive.
  const seeded = {
    repos: { 'o/r': { issue: { etag: '"seed"', primed: true, seen: [1] } } },
    pending: [{ key: 'o/r#1', prompt: 'GitHub 新 issue：o/r #1 遗留在队列里的旧条目' }],
  };
  const { delivered, text, state } = await scenario({ liveQQ: true, seed: seeded });
  check('the parked item was delivered on the first round', delivered.length === 1);
  check('it is the item that was on disk', text.includes('遗留在队列里的旧条目'));
  check('the queue on disk is now empty', (state.pending ?? []).length === 0);
}

process.exit(failed === 0 ? 0 : 1);
