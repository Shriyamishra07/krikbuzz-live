import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { SlidingWindowRateLimiter, postChatMessage } from '../src/chat.js';
import { hashPassword } from '../src/auth.js';

test('SlidingWindowRateLimiter allows 5 messages per 10 seconds and blocks the 6th', () => {
  const rl = new SlidingWindowRateLimiter({ max: 5, windowMs: 10000 });
  const t0 = 100000;
  for (let i = 0; i < 5; i++) {
    assert.equal(rl.check('u1', t0 + i * 100).allowed, true);
  }
  const blocked = rl.check('u1', t0 + 1000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 0);

  // After window slides past t0
  assert.equal(rl.check('u1', t0 + 10001).allowed, true);
});

test('postChatMessage allows clean cheering and blocks abusive text with HTTP 422', async () => {
  const db = openDatabase(':memory:', {});
  db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, ?)').run('fan@test.com', 'Fan', hashPassword('secret123'), 'fan');
  const user = db.prepare('SELECT id, email, name, role FROM users WHERE email = ?').get('fan@test.com');
  const rl = new SlidingWindowRateLimiter({ max: 5, windowMs: 10000 });
  const config = { llmProvider: 'none' };

  const okMsg = await postChatMessage({ db, config, rateLimiter: rl, matchId: 'demo', user, text: 'What a cover drive! Come on Mumbai!' });
  assert.equal(okMsg.text, 'What a cover drive! Come on Mumbai!');

  await assert.rejects(
    () => postChatMessage({ db, config, rateLimiter: rl, matchId: 'demo', user, text: 'You are a fucking idiot' }),
    (err) => err.status === 422
  );

  // Obfuscated abuse also rejected with 422
  await assert.rejects(
    () => postChatMessage({ db, config, rateLimiter: rl, matchId: 'demo', user, text: 'k.i.l.l yourself' }),
    (err) => err.status === 422
  );

  db.close();
});
