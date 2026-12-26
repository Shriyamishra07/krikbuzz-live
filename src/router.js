import fs from 'node:fs';
import path from 'node:path';
import {
  HttpError,
  hashPassword,
  verifyPassword,
  signToken,
  sanitizeUser,
  authenticateRequest,
  requireAuth,
  requireAdmin,
} from './auth.js';
import { computeMatchScoreboard } from './stats.js';
import { formatBallPayload } from './simulator.js';
import { placePrediction, getLeaderboard, getUserPredictions } from './predictions.js';
import { postChatMessage, getRecentChatMessages } from './chat.js';
import { answerMatchQuestion } from './ai.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new HttpError(413, 'Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'Request body must be a JSON object.'));
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'Invalid JSON request body.'));
      }
    });
    req.on('error', () => reject(new HttpError(400, 'Failed to read request body.')));
  });
}

function getMatchOr404(db, matchId) {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!match) throw new HttpError(404, `Match '${matchId}' not found.`);
  return match;
}

function serveStatic(res, publicDir, pathname) {
  const cleanPath = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
  const fullPath = path.resolve(publicDir, `.${cleanPath}`);
  if (!fullPath.startsWith(path.resolve(publicDir))) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  let target = fullPath;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    // SPA fallback for extensionless routes
    if (!path.extname(cleanPath)) {
      target = path.join(publicDir, 'index.html');
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
  }

  const ext = path.extname(target).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl = cleanPath === '/sw.js' ? 'no-cache' : 'public, max-age=300';
  res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': cacheControl });
  fs.createReadStream(target).pipe(res);
}

export function createRequestHandler({ db, config, wsHub, simulator, rateLimiter }) {
  return async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      });
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      sendJson(res, 400, { error: 'Malformed URL' });
      return;
    }

    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    // Non-API requests serve the mobile-first PWA frontend
    if (!pathname.startsWith('/api/')) {
      serveStatic(res, config.publicDir, pathname);
      return;
    }

    try {
      // -------------------------------------------------------------------
      // Health Check (Required Contract)
      // -------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          status: 'ok',
          instanceId: config.instanceId,
          llmProvider: config.llmProvider,
          wsClients: wsHub ? wsHub.totalClients : 0,
        });
        return;
      }

      // -------------------------------------------------------------------
      // Auth Endpoints (Required Contract)
      // -------------------------------------------------------------------
      if (method === 'POST' && pathname === '/api/auth/signup') {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const name = String(body.name || '').trim();

        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          throw new HttpError(400, 'Please provide a valid email address.');
        }
        if (password.length < 6) {
          throw new HttpError(400, 'Password must be at least 6 characters.');
        }
        if (!name || name.length < 2) {
          throw new HttpError(400, 'Name must be at least 2 characters.');
        }

        const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
        if (existing) {
          throw new HttpError(409, 'An account with this email already exists.');
        }

        // Public signup always assigns 'fan' role (never trust client-supplied role!)
        const passwordHash = hashPassword(password);
        const info = db
          .prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, ?)')
          .run(email, name.slice(0, 60), passwordHash, 'fan');

        const user = sanitizeUser(db.prepare('SELECT id, email, name, role FROM users WHERE id = ?').get(info.lastInsertRowid));
        const token = signToken({ sub: user.id, email: user.email, role: user.role }, config.jwtSecret, config.tokenTtlSeconds);
        sendJson(res, 201, { token, user });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        if (!email || !password) {
          throw new HttpError(400, 'Email and password are required.');
        }

        const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
        if (!row || !verifyPassword(password, row.password_hash)) {
          throw new HttpError(401, 'Invalid email or password.');
        }

        const user = sanitizeUser(row);
        const token = signToken({ sub: user.id, email: user.email, role: user.role }, config.jwtSecret, config.tokenTtlSeconds);
        sendJson(res, 200, { token, user });
        return;
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        const user = requireAuth(req, db, config);
        sendJson(res, 200, { user });
        return;
      }

      // -------------------------------------------------------------------
      // Push notification subscription (Bonus)
      // -------------------------------------------------------------------
      if (method === 'POST' && pathname === '/api/notifications/subscribe') {
        const user = authenticateRequest(req, db, config);
        const body = await readJsonBody(req);
        const endpoint = String(body.endpoint || '').trim();
        if (!endpoint) throw new HttpError(400, 'Subscription endpoint required.');
        db.prepare(`
          INSERT OR REPLACE INTO push_subscriptions (user_id, match_id, endpoint, keys_json)
          VALUES (?, ?, ?, ?)
        `).run(user ? user.id : null, body.matchId || 'demo', endpoint, JSON.stringify(body.keys || {}));
        sendJson(res, 201, { subscribed: true });
        return;
      }

      // -------------------------------------------------------------------
      // Matches Endpoints (Required Contract)
      // -------------------------------------------------------------------
      if (method === 'GET' && pathname === '/api/matches') {
        const rows = db.prepare('SELECT * FROM matches ORDER BY is_demo DESC, created_at ASC').all();
        const matches = rows.map((match) => {
          const balls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(match.id);
          const summaries = db.prepare('SELECT * FROM innings_summaries WHERE match_id = ? ORDER BY innings ASC').all(match.id);
          const sb = computeMatchScoreboard(match, balls, summaries);
          return {
            id: match.id,
            title: sb.title,
            shortTitle: sb.shortTitle,
            teamA: sb.teamA,
            teamAShort: sb.teamAShort,
            teamB: sb.teamB,
            teamBShort: sb.teamBShort,
            venue: sb.venue,
            format: sb.format,
            oversPerInnings: sb.oversPerInnings,
            status: sb.status,
            currentInnings: sb.currentInnings,
            round: sb.round,
            target: sb.target,
            resultText: sb.resultText,
            lastSeq: sb.lastSeq,
            liveScore: sb.liveScore,
            innings: {
              1: { battingTeam: sb.innings[1].battingTeam, scoreText: sb.innings[1].scoreText, overs: sb.innings[1].overs, runRate: sb.innings[1].runRate },
              2: { battingTeam: sb.innings[2].battingTeam, scoreText: sb.innings[2].scoreText, overs: sb.innings[2].overs, runRate: sb.innings[2].runRate },
            },
          };
        });
        sendJson(res, 200, { matches });
        return;
      }

      // Match-scoped routes: /api/matches/:id/...
      const matchRoute = pathname.match(/^\/api\/matches\/([^/]+)(?:\/(.*))?$/);
      if (matchRoute) {
        const matchId = decodeURIComponent(matchRoute[1]);
        const subPath = matchRoute[2] || '';

        // GET /api/matches/:id
        if (method === 'GET' && subPath === '') {
          const match = getMatchOr404(db, matchId);
          const balls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(matchId);
          const summaries = db.prepare('SELECT * FROM innings_summaries WHERE match_id = ? ORDER BY innings ASC').all(matchId);
          const scoreboard = computeMatchScoreboard(match, balls, summaries);
          sendJson(res, 200, { match: scoreboard });
          return;
        }

        // GET /api/matches/:id/balls?since=<seq> (Required Contract)
        if (method === 'GET' && subPath === 'balls') {
          getMatchOr404(db, matchId);
          const rawSince = url.searchParams.get('since');
          const sinceSeq = rawSince !== null && rawSince !== '' ? Math.max(0, Number.parseInt(rawSince, 10) || 0) : 0;
          const rows = db
            .prepare('SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC')
            .all(matchId, sinceSeq);
          sendJson(res, 200, {
            matchId,
            since: sinceSeq,
            balls: rows.map(formatBallPayload),
          });
          return;
        }

        // POST /api/matches/:id/predictions (Required Contract)
        if (method === 'POST' && subPath === 'predictions') {
          const user = requireAuth(req, db, config);
          const body = await readJsonBody(req);
          const prediction = placePrediction(db, {
            matchId,
            userId: user.id,
            innings: body.innings,
            over: body.over,
            bucket: body.bucket,
          });
          sendJson(res, 201, { prediction });
          return;
        }

        // GET /api/matches/:id/predictions/me
        if (method === 'GET' && subPath === 'predictions/me') {
          const user = requireAuth(req, db, config);
          const match = getMatchOr404(db, matchId);
          const predictions = getUserPredictions(db, matchId, user.id, url.searchParams.get('all') === '1' ? null : match.current_round);
          sendJson(res, 200, { predictions });
          return;
        }

        // GET /api/matches/:id/leaderboard (Required Contract)
        if (method === 'GET' && subPath === 'leaderboard') {
          getMatchOr404(db, matchId);
          const leaderboard = getLeaderboard(db, matchId);
          sendJson(res, 200, { matchId, leaderboard });
          return;
        }

        // GET /api/matches/:id/chat
        if (method === 'GET' && subPath === 'chat') {
          getMatchOr404(db, matchId);
          const limit = Number.parseInt(url.searchParams.get('limit') || '50', 10) || 50;
          const messages = getRecentChatMessages(db, matchId, limit);
          sendJson(res, 200, { matchId, messages });
          return;
        }

        // POST /api/matches/:id/chat (Required Contract)
        if (method === 'POST' && subPath === 'chat') {
          const user = requireAuth(req, db, config);
          const body = await readJsonBody(req);
          const message = await postChatMessage({
            db,
            config,
            rateLimiter,
            matchId,
            user,
            text: body.text,
          });
          if (wsHub) {
            wsHub.publishEvent({ type: 'chat', matchId, message });
          }
          sendJson(res, 201, { message });
          return;
        }

        // POST /api/matches/:id/ask (Required Contract)
        if (method === 'POST' && subPath === 'ask') {
          const match = getMatchOr404(db, matchId);
          const body = await readJsonBody(req);
          const question = String(body.question || '').trim();
          if (!question) {
            throw new HttpError(400, 'Field "question" is required.');
          }
          const balls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(matchId);
          const summaries = db.prepare('SELECT * FROM innings_summaries WHERE match_id = ? ORDER BY innings ASC').all(matchId);
          const result = await answerMatchQuestion(question, match, balls, summaries, config);
          sendJson(res, 200, result);
          return;
        }

        // POST /api/matches/:id/simulate (Required Contract — ADMIN ONLY)
        if (method === 'POST' && subPath === 'simulate') {
          requireAdmin(req, db, config);
          getMatchOr404(db, matchId);
          const body = await readJsonBody(req);
          const count = Math.min(30, Math.max(1, Number.parseInt(body.count, 10) || 1));

          if (body.reset) {
            const result = simulator.startNextRound(matchId);
            sendJson(res, 200, { ok: true, ...result });
            return;
          }

          if (count === 1) {
            const result = await simulator.step(matchId, body);
            sendJson(res, 200, { ok: true, ...result });
          } else {
            const results = [];
            for (let i = 0; i < count; i++) {
              results.push(await simulator.step(matchId, body));
            }
            const last = results[results.length - 1];
            sendJson(res, 200, { ok: true, count: results.length, balls: results.map((r) => r?.ball).filter(Boolean), scoreboard: last?.scoreboard });
          }
          return;
        }
      }

      throw new HttpError(404, `API endpoint not found: ${method} ${pathname}`);
    } catch (err) {
      if (err instanceof HttpError) {
        const extraHeaders = {};
        if (err.status === 429 && err.extra?.retryAfterSeconds) {
          extraHeaders['Retry-After'] = String(err.extra.retryAfterSeconds);
        }
        sendJson(res, err.status, { error: err.message, ...err.extra }, extraHeaders);
        return;
      }
      console.error('[api] unhandled error:', err);
      sendJson(res, 500, { error: 'Internal server error' });
    }
  };
}
