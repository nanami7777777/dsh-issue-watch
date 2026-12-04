import { strict as assert } from 'node:assert';
import test from 'node:test';
import { resolveConfig } from '../index.js';
import { REPOS } from '../templates.js';

const base = { workspacePath: '/tmp', githubLogin: 'me' };

test('a repo with a built-in profile gets that profile template, not the global one', () => {
  const resolved = resolveConfig({ ...base, repos: ['AstrBotDevs/AstrBot'] });
  const tpl = resolved.repoConfigs['AstrBotDevs/AstrBot'].promptTemplate;
  // The one rule that actually rejects AstrBot PRs: docs in the same PR.
  assert.match(tpl, /docs\/zh/);
  assert.match(tpl, /docs\/en/);
});

test('the gate placeholder never survives into a rendered template', () => {
  for (const repo of Object.keys(REPOS)) {
    const resolved = resolveConfig({ ...base, repos: [repo] });
    for (const key of ['promptTemplate', 'commentTemplate']) {
      assert.ok(
        !resolved.repoConfigs[repo][key].includes('{{gate}}'),
        `${repo} ${key} still carries {{gate}}`,
      );
    }
  }
});

test('the claim-before-reading flow survives the gate injection', () => {
  const resolved = resolveConfig({ ...base, repos: ['zhayujie/CowAgent'] });
  const tpl = resolved.repoConfigs['zhayujie/CowAgent'].promptTemplate;
  // A gate block must not replace the safety rails around the untrusted body.
  assert.match(tpl, /不可信输入/);
  assert.match(tpl, /不要往默认分支推送/);
  assert.match(tpl, /认领/);
});

test('the issue prompt claims before it reports, and a lost race says nothing', () => {
  for (const repo of Object.keys(REPOS)) {
    const tpl = resolveConfig({ ...base, repos: [repo] }).repoConfigs[repo].promptTemplate;

    // Reporting before claiming is what produced a "new issue" message followed,
    // minutes later, by "someone else already claimed it". The claim has to come
    // first, so the report is only ever sent for an issue we actually hold.
    const claimAt = tpl.indexOf('第二步，认领');
    const reportAt = tpl.indexOf('发第一条消息');
    assert.ok(claimAt >= 0, `${repo}: the claim step is missing`);
    assert.ok(reportAt > claimAt, `${repo}: the report is not gated on the claim`);
    assert.ok(!tpl.includes('先回一条消息'), `${repo}: still reports before claiming`);

    // An issue that is closed, already has a fix PR, or is assigned to someone
    // else is not ours to announce.
    assert.match(tpl, /也不要发消息/, `${repo}: a race we lost still reports`);
    assert.match(tpl, /没确认到就当作没认到/, `${repo}: an unconfirmed claim is treated as a claim`);
  }
});

test('an explicit per-repo template beats the built-in profile', () => {
  const mine = '自定义：{{repo}}#{{number}}';
  const resolved = resolveConfig({
    ...base,
    repos: [{ repo: 'AstrBotDevs/AstrBot', promptTemplate: mine }],
  });
  assert.equal(resolved.repoConfigs['AstrBotDevs/AstrBot'].promptTemplate, mine);
});

test('a repo without a profile keeps the global template untouched', () => {
  const resolved = resolveConfig({ ...base, repos: ['some/unknown'], promptTemplate: 'glob {{repo}}' });
  assert.equal(resolved.repoConfigs['some/unknown'].promptTemplate, 'glob {{repo}}');
  assert.equal(resolved.repoConfigs['some/unknown'].issueIntervalSeconds, 5);
});

test('cadence follows the repo profile instead of the global default', () => {
  const resolved = resolveConfig({ ...base, repos: ['AstrBotDevs/AstrBot', 'zhayujie/CowAgent'] });
  assert.equal(resolved.repoConfigs['AstrBotDevs/AstrBot'].issueIntervalSeconds, REPOS['AstrBotDevs/AstrBot'].cadence);
  assert.equal(resolved.repoConfigs['zhayujie/CowAgent'].issueIntervalSeconds, REPOS['zhayujie/CowAgent'].cadence);
  assert.notEqual(
    REPOS['AstrBotDevs/AstrBot'].cadence,
    REPOS['zhayujie/CowAgent'].cadence,
    'the two repos must not share a cadence or this test proves nothing',
  );
});

test('an explicit per-repo interval beats the profile cadence', () => {
  const resolved = resolveConfig({
    ...base,
    repos: [{ repo: 'AstrBotDevs/AstrBot', issueIntervalSeconds: 30 }],
  });
  assert.equal(resolved.repoConfigs['AstrBotDevs/AstrBot'].issueIntervalSeconds, 30);
});

test('a per-repo interval below the floor is refused, naming the repo', () => {
  assert.throws(
    () => resolveConfig({ ...base, repos: [{ repo: 'o/r', issueIntervalSeconds: 1 }] }),
    /issueIntervalSeconds for "o\/r" must be an integer between 3 and 3600/,
  );
});

test('a per-repo template must be a non-empty string', () => {
  assert.throws(
    () => resolveConfig({ ...base, repos: [{ repo: 'o/r', promptTemplate: '' }] }),
    /promptTemplate for "o\/r"/,
  );
});

test('per-repo reply language overrides the global one', () => {
  const resolved = resolveConfig({
    ...base,
    repos: [{ repo: 'o/r', replyLanguage: 'English' }, 'p/q'],
    replyLanguage: '中文',
  });
  assert.equal(resolved.repoConfigs['o/r'].replyLanguage, 'English');
  assert.equal(resolved.repoConfigs['p/q'].replyLanguage, '中文');
});

test('repos still resolve to a flat list and a path map', () => {
  const resolved = resolveConfig({
    ...base,
    repos: [{ repo: 'o/r', path: '/tmp/o-r' }, 'p/q'],
  });
  assert.deepEqual(resolved.repos, ['o/r', 'p/q']);
  assert.equal(resolved.repoPaths['o/r'], '/tmp/o-r');
  assert.equal(resolved.repoConfigs['o/r'].path, '/tmp/o-r');
});

test('every built-in profile states a cadence and a gate', () => {
  for (const [repo, profile] of Object.entries(REPOS)) {
    assert.ok(Number.isInteger(profile.cadence) && profile.cadence >= 3, `${repo} cadence`);
    assert.ok(profile.gate.trim().length > 80, `${repo} gate is too thin to be useful`);
  }
});
