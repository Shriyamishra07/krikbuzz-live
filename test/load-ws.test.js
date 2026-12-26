import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppServer } from '../src/server.js';

function openClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const balls = [];
    const timestamps = new Map();
    ws.onopen = () => resolve({ ws, balls, timestamps });
    ws.onerror = reject;
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'ball') {
        balls.push(msg.seq);
        timestamps.set(msg.seq, performance.now());
      }
    };
  });
}

test('50 concurrent WS clients receive every live ball within 1s and reconnect replays missed balls in order', async () => {
  const app = await createAppServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: ':memory:',
    simulatorEnabled: false,
    llmProvider: 'none',
  });
  const { port } = await app.start();
  const wsUrl = `ws://127.0.0.1:${port}/ws?matchId=demo&since=0`;

  const CLIENT_COUNT = 50;
  const clients = await Promise.all(Array.from({ length: CLIENT_COUNT }, () => openClient(wsUrl)));

  try {
    assert.equal(app.wsHub.totalClients, CLIENT_COUNT);

    // Emit 5 rapid balls and measure worst-case delivery latency across all 50 clients
    const sentAt = new Map();
    for (let seq = 1; seq <= 5; seq++) {
      sentAt.set(seq, performance.now());
      await app.simulator.step('demo', { runs: seq % 2 === 0 ? 4 : 1 });
    }

    // Wait up to 1s for every client to receive seq 1..5
    const deadline = performance.now() + 1000;
    while (performance.now() < deadline) {
      const allGotAll = clients.every((c) => c.balls.length >= 5);
      if (allGotAll) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    let maxLatencyMs = 0;
    for (const c of clients) {
      assert.deepEqual(c.balls, [1, 2, 3, 4, 5]);
      for (const [seq, received] of c.timestamps.entries()) {
        const latency = received - sentAt.get(seq);
        if (latency > maxLatencyMs) maxLatencyMs = latency;
      }
    }
    assert.ok(maxLatencyMs < 1000, `Expected max latency < 1000ms, got ${maxLatencyMs.toFixed(1)}ms`);

    // Simulate a fan disconnecting at seq=2, missing balls 3,4,5,6,7, then reconnecting with since=2
    await app.simulator.step('demo', { runs: 6 }); // seq 6
    await app.simulator.step('demo', { wicket: true }); // seq 7

    const lateClient = await openClient(`ws://127.0.0.1:${port}/ws?matchId=demo&since=2`);
    const replayDeadline = performance.now() + 1000;
    while (performance.now() < replayDeadline && lateClient.balls.length < 5) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(lateClient.balls, [3, 4, 5, 6, 7]);
    lateClient.ws.close();

    console.log(`  [load-ws] 50 clients x 5 balls delivered. Worst-case latency: ${maxLatencyMs.toFixed(2)} ms`);
  } finally {
    for (const c of clients) c.ws.close();
    await app.stop();
  }
});
