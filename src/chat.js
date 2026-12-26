import { HttpError } from './auth.js';
import { moderateChatMessage } from './ai.js';

export class SlidingWindowRateLimiter {
  constructor({ max = 5, windowMs = 10000 } = {}) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  check(key, now = Date.now()) {
    const cutoff = now - this.windowMs;
    const list = (this.hits.get(key) || []).filter((ts) => ts > cutoff);
    if (list.length >= this.max) {
      const oldest = list[0];
      const retryAfterMs = Math.max(100, oldest + this.windowMs - now);
      this.hits.set(key, list);
      return { allowed: false, retryAfterMs, remaining: 0 };
    }
    list.push(now);
    this.hits.set(key, list);
    return { allowed: true, retryAfterMs: 0, remaining: this.max - list.length };
  }

  reset(key) {
    if (key === undefined) this.hits.clear();
    else this.hits.delete(key);
  }
}

export async function postChatMessage({ db, config, rateLimiter, matchId, user, text }) {
  const match = db.prepare('SELECT id FROM matches WHERE id = ?').get(matchId);
  if (!match) {
    throw new HttpError(404, `Match '${matchId}' not found.`);
  }

  const trimmed = String(text ?? '').trim();
  if (!trimmed) {
    throw new HttpError(400, 'Chat message text cannot be empty.');
  }
  if (trimmed.length > 500) {
    throw new HttpError(400, 'Chat message must be 500 characters or fewer.');
  }

  // Enforce 5 messages per 10 seconds per user (per match or globally per user)
  const limitResult = rateLimiter.check(`${user.id}`);
  if (!limitResult.allowed) {
    throw new HttpError(429, `Rate limit exceeded: max ${rateLimiter.max} messages per ${rateLimiter.windowMs / 1000} seconds.`, {
      retryAfterSeconds: Math.ceil(limitResult.retryAfterMs / 1000),
    });
  }

  // AI Moderation → HTTP 422 on abuse
  const moderation = await moderateChatMessage(trimmed, config);
  if (!moderation.allowed) {
    throw new HttpError(422, 'Message blocked by AI moderation.', {
      reason: moderation.reason || 'Abusive or inappropriate content detected.',
    });
  }

  const info = db
    .prepare(`
      INSERT INTO chat_messages (match_id, user_id, user_name, user_role, text)
      VALUES (?, ?, ?, ?, ?)
    `)
    .run(matchId, user.id, user.name, user.role, trimmed);

  const row = db
    .prepare('SELECT id, match_id, user_id, user_name, user_role, text, created_at FROM chat_messages WHERE id = ?')
    .get(info.lastInsertRowid);

  return {
    id: row.id,
    matchId: row.match_id,
    userId: row.user_id,
    userName: row.user_name,
    userRole: row.user_role,
    text: row.text,
    createdAt: row.created_at,
  };
}

export function getRecentChatMessages(db, matchId, limit = 50) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const rows = db
    .prepare(`
      SELECT id, match_id, user_id, user_name, user_role, text, created_at
      FROM chat_messages
      WHERE match_id = ?
      ORDER BY id DESC
      LIMIT ?
    `)
    .all(matchId, safeLimit);

  return rows.reverse().map((row) => ({
    id: row.id,
    matchId: row.match_id,
    userId: row.user_id,
    userName: row.user_name,
    userRole: row.user_role,
    text: row.text,
    createdAt: row.created_at,
  }));
}
