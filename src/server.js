import http from 'node:http';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { SlidingWindowRateLimiter } from './chat.js';
import { WebSocketHub } from './ws-hub.js';
import { RedisPubSubBridge } from './redis-pubsub.js';
import { MatchSimulator } from './simulator.js';
import { createRequestHandler } from './router.js';

export async function createAppServer(overrides = {}) {
  const config = loadConfig(overrides);
  const db = openDatabase(config.dbPath, config);
  const rateLimiter = new SlidingWindowRateLimiter({
    max: config.chatRateLimitMax,
    windowMs: config.chatRateLimitWindowMs,
  });

  let wsHub;
  const redisBridge = config.redisUrl
    ? new RedisPubSubBridge({
        redisUrl: config.redisUrl,
        instanceId: config.instanceId,
        onRemoteEvent: (event) => {
          if (wsHub) wsHub.publishEvent(event, { fromRedis: true });
        },
      })
    : null;

  if (redisBridge) {
    await redisBridge.connect();
  }

  wsHub = new WebSocketHub({ db, redisBridge });

  const simulator = new MatchSimulator({
    db,
    config,
    onEvent: (event) => {
      wsHub.publishEvent(event);
    },
  });

  const requestHandler = createRequestHandler({ db, config, wsHub, simulator, rateLimiter });
  const server = http.createServer(requestHandler);

  server.on('upgrade', (req, socket, head) => {
    wsHub.handleUpgrade(req, socket, head);
  });

  async function start() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, resolve);
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : config.port;
    simulator.start();
    return { port, host: config.host };
  }

  async function stop() {
    simulator.stop();
    wsHub.closeAll();
    if (redisBridge) redisBridge.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
    db.close();
  }

  return { server, db, config, wsHub, simulator, rateLimiter, start, stop };
}

// Direct CLI entrypoint
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  const app = await createAppServer();
  const { port } = await app.start();
  console.log(`Krikbuzz Live [${app.config.instanceId}] running at http://localhost:${port}`);
  console.log(`  Live WS hub   : ws://localhost:${port}/ws?matchId=demo`);
  console.log(`  AI provider   : ${app.config.llmProvider}`);
  console.log(`  Simulator     : ${app.config.simulatorEnabled ? `ON (${app.config.simulatorIntervalMs}ms)` : 'OFF'}`);
  console.log(`  Redis pub/sub : ${app.config.redisUrl || 'disabled (single instance)'}`);

  const shutdown = async () => {
    console.log('\nShutting down Krikbuzz Live...');
    await app.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
