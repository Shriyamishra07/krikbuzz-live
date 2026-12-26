import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppServer } from '../src/server.js';

async function jsonReq(baseUrl, path, { method = 'GET', token = null, body = undefined } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function collectWsMessages(url, count, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs = [];
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`Timed out waiting for ${count} WS messages (got ${msgs.length})`));
    }, timeoutMs);

    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'ball') {
        msgs.push(msg);
        if (msgs.length >= count) {
          clearTimeout(timer);
          ws.close();
          resolve(msgs);
        }
      }
    };
    ws.onerror = (err) => {
      clearTimeout(timer);
      reject(err);
    };
  });
}

test('Full HTTP + WebSocket contract test suite', async () => {
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: ':memory:',
    simulatorEnabled: false,
    llmProvider: 'none',
    adminEmail: 'admin@test.local',
    adminPassword: 'AdminPassword1!',
  });
  const { port } = await app.start();
  const base = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  try {
    // 1. Health check
    const health = await jsonReq(base, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.status, 'ok');

    // 2. Auth signup (cannot self-assign admin!)
    const signup = await jsonReq(base, '/api/auth/signup', {
      method: 'POST',
      body: { email: 'fan1@test.local', password: 'Password123', name: 'Fan One', role: 'admin' },
    });
    assert.equal(signup.status, 201);
    assert.ok(signup.data.token);
    assert.equal(signup.data.user.role, 'fan');
    const fanToken = signup.data.token;

    // Login as seeded admin
    const adminLogin = await jsonReq(base, '/api/auth/login', {
      method: 'POST',
      body: { email: 'admin@test.local', password: 'AdminPassword1!' },
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.data.user.role, 'admin');
    const adminToken = adminLogin.data.token;

    // 3. Simulate is strictly admin-only
    assert.equal((await jsonReq(base, '/api/matches/demo/simulate', { method: 'POST', body: {} })).status, 401);
    assert.equal((await jsonReq(base, '/api/matches/demo/simulate', { method: 'POST', token: fanToken, body: {} })).status, 403);

    // 4. Matches listing
    const matches = await jsonReq(base, '/api/matches');
    assert.equal(matches.status, 200);
    assert.ok(matches.data.matches.some((m) => m.id === 'demo'));

    // 5. Prediction before over 1 starts -> allowed; duplicate -> 409
    const pred1 = await jsonReq(base, '/api/matches/demo/predictions', {
      method: 'POST',
      token: fanToken,
      body: { innings: 1, over: 1, bucket: '11+' },
    });
    assert.equal(pred1.status, 201);

    const predDup = await jsonReq(base, '/api/matches/demo/predictions', {
      method: 'POST',
      token: fanToken,
      body: { innings: 1, over: 1, bucket: '0-5' },
    });
    assert.equal(predDup.status, 409);

    // 6. Admin simulates 6 balls of 2 runs each = 12 runs (bucket 11+) -> exact match 10 pts!
    for (let i = 0; i < 6; i++) {
      const sim = await jsonReq(base, '/api/matches/demo/simulate', {
        method: 'POST',
        token: adminToken,
        body: { runs: 2 },
      });
      assert.equal(sim.status, 200);
      assert.equal(sim.data.ball.seq, i + 1);
    }

    // Over 1 is locked now
    const predLocked = await jsonReq(base, '/api/matches/demo/predictions', {
      method: 'POST',
      token: fanToken,
      body: { innings: 1, over: 1, bucket: '6-10' },
    });
    assert.equal(predLocked.status, 409);

    // Leaderboard reflects 10 points
    const lb = await jsonReq(base, '/api/matches/demo/leaderboard');
    assert.equal(lb.status, 200);
    assert.equal(lb.data.leaderboard[0].name, 'Fan One');
    assert.equal(lb.data.leaderboard[0].points, 10);

    // 7. REST balls replay: since=2 returns seq 3,4,5,6
    const sinceRes = await jsonReq(base, '/api/matches/demo/balls?since=2');
    assert.equal(sinceRes.status, 200);
    assert.deepEqual(sinceRes.data.balls.map((b) => b.seq), [3, 4, 5, 6]);

    // 8. WebSocket replay: since=3 delivers seq 4,5,6 in order
    const replayed = await collectWsMessages(`${wsBase}/ws?matchId=demo&since=3`, 3);
    assert.deepEqual(replayed.map((m) => m.seq), [4, 5, 6]);
    assert.ok(replayed.every((m) => m.type === 'ball'));

    // 9. Chat moderation 422 + rate limit 429
    const badChat = await jsonReq(base, '/api/matches/demo/chat', {
      method: 'POST',
      token: fanToken,
      body: { text: 'shut up asshole' },
    });
    assert.equal(badChat.status, 422);

    // Send 4 more valid messages (total 5 including the rejected attempt already counted in window -> next hits 429!)
    let got429 = false;
    for (let i = 0; i < 6; i++) {
      const r = await jsonReq(base, '/api/matches/demo/chat', {
        method: 'POST',
        token: fanToken,
        body: { text: `Great shot number ${i + 1}!` },
      });
      if (r.status === 429) {
        got429 = true;
        break;
      }
      assert.equal(r.status, 201);
    }
    assert.equal(got429, true);

    // 10. Ask the match returns grounded answer & refuses weather
    const ask = await jsonReq(base, '/api/matches/demo/ask', {
      method: 'POST',
      body: { question: 'What is the current score?' },
    });
    assert.equal(ask.status, 200);
    assert.match(ask.data.answer, /12\/0/);

    const refuse = await jsonReq(base, '/api/matches/demo/ask', {
      method: 'POST',
      body: { question: 'What is the weather forecast at Wankhede?' },
    });
    assert.equal(refuse.status, 200);
    assert.match(refuse.data.answer, /not available|isn't available/i);
  } finally {
    await app.stop();
  }
});
