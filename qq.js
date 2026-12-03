/**
 * Read the QQ session bindings that dsh-qqbot keeps on disk.
 *
 * dsh-qqbot never exposes a service, so the only way to learn which dsh session
 * currently backs a QQ conversation is this file:
 *
 *   { "sessionIds": { "qqbot:<appId>:<kind>:<peerId>": "session-<uuid>" } }
 *
 * Session ids are stable across restarts (the plugin resumes them), so a mapping
 * read at any time still points at the conversation the user last talked to. The
 * live *agent* behind it, however, only exists after qqbot has opened the
 * session in this process — see the delivery path in index.js.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_PREFS_FILE = join(homedir(), '.dsh-qqbot', 'model-prefs.json');

/**
 * Which dsh session ids should receive notifications.
 *
 * An explicit `sessionId` always wins: it is the only way to be unambiguous when
 * several QQ peers have been talking to the bot. Otherwise every bound peer is
 * a candidate and the caller picks the first one whose agent is live.
 *
 * @param {object} prefs parsed model-prefs.json (any shape is tolerated)
 * @param {{ sessionId?: string, appId?: string }} [options]
 * @returns {string[]} de-duplicated session ids, in file order
 */
export function selectQQSessionIds(prefs, options = {}) {
  const { sessionId, appId } = options;
  if (typeof sessionId === 'string' && sessionId.length > 0) return [sessionId];

  const map = prefs?.sessionIds;
  if (map === null || typeof map !== 'object') return [];

  const bound = Object.entries(map).filter(([, id]) => typeof id === 'string' && id.length > 0);
  // Keys are "qqbot:<appId>:<kind>:<peerId>". Scoping by appId keeps a second
  // bot on the same machine from stealing this deployment's notifications.
  const scoped = typeof appId === 'string' && appId.length > 0
    ? bound.filter(([key]) => key.startsWith(`qqbot:${appId}:`))
    : bound;

  return [...new Set(scoped.map(([, id]) => id))];
}

/**
 * Load model-prefs.json, tolerating every failure mode.
 *
 * A missing or corrupt file means "no QQ channel yet", which is a normal state
 * (the user has not messaged the bot), not an error worth crashing a poll round
 * over.
 *
 * @param {string} [file]
 * @returns {Promise<object>}
 */
export async function readQQPrefs(file = DEFAULT_PREFS_FILE) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}
