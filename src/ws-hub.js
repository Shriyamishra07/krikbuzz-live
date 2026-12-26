import crypto from 'node:crypto';
import { formatBallPayload } from './simulator.js';
import { computeMatchScoreboard } from './stats.js';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function encodeTextFrame(text) {
  return encodeFrame(0x1, Buffer.from(text, 'utf8'));
}

function encodePongFrame(payloadBuf = Buffer.alloc(0)) {
  return encodeFrame(0xA, payloadBuf);
}

function encodeCloseFrame(code = 1000) {
  const buf = Buffer.alloc(2);
  buf.writeUInt16BE(code, 0);
  return encodeFrame(0x8, buf);
}

function attachFrameParser(socket, { onText, onClose, onPing }) {
  let buffer = Buffer.alloc(0);
  let fragChunks = [];

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > 1024n * 1024n) {
          socket.destroy();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;

      const maskKey = masked ? buffer.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + payloadLen));
      buffer = buffer.subarray(offset + maskLen + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        onClose();
        return;
      }
      if (opcode === 0x9) {
        onPing(payload);
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }
      if (opcode === 0x1 || opcode === 0x0) {
        fragChunks.push(payload);
        if (fin) {
          const text = Buffer.concat(fragChunks).toString('utf8');
          fragChunks = [];
          onText(text);
        }
      }
    }
  });
}

export function buildBallMessage(event) {
  const ball = event.ball || event;
  return {
    type: 'ball',
    matchId: event.matchId || ball.matchId,
    seq: ball.seq,
    round: ball.round,
    innings: ball.innings,
    over: ball.over,
    ballInOver: ball.ballInOver,
    overLabel: ball.overLabel,
    batsman: ball.batsman,
    nonStriker: ball.nonStriker,
    bowler: ball.bowler,
    runsBat: ball.runsBat,
    extraType: ball.extraType,
    runsExtra: ball.runsExtra,
    runsTotal: ball.runsTotal,
    runs: ball.runsTotal,
    isLegal: Boolean(ball.isLegal),
    isWicket: Boolean(ball.isWicket),
    wicketType: ball.wicketType,
    dismissedBatter: ball.dismissedBatter,
    shot: ball.shot,
    scoreAfter: ball.scoreAfter,
    commentary: ball.commentary,
    commentarySource: ball.commentarySource,
    createdAt: ball.createdAt,
    ball,
    scoreboard: event.scoreboard || null,
    overCompleted: Boolean(event.overCompleted),
    inningsEnded: Boolean(event.inningsEnded),
  };
}

export class WebSocketHub {
  constructor({ db, redisBridge = null, pingIntervalMs = 25000 }) {
    this.db = db;
    this.redisBridge = redisBridge;
    this.rooms = new Map(); // matchId -> Set<client>
    this.totalClients = 0;

    this.pingTimer = setInterval(() => {
      const pingFrame = encodeFrame(0x9, Buffer.alloc(0));
      for (const clients of this.rooms.values()) {
        for (const client of clients) {
          if (!client.alive) {
            this.removeClient(client);
            client.socket.destroy();
            continue;
          }
          client.alive = false;
          this.safeWrite(client, pingFrame);
        }
      }
    }, pingIntervalMs);
    if (typeof this.pingTimer.unref === 'function') this.pingTimer.unref();
  }

  handleUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    if (!key || upgradeHeader !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const matchId = url.searchParams.get('matchId') || 'demo';
    const match = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const rawSince = url.searchParams.get('since');
    const sinceSeq = rawSince !== null && rawSince !== '' ? Math.max(0, Number.parseInt(rawSince, 10) || 0) : 0;

    const accept = crypto
      .createHash('sha1')
      .update(key + WS_MAGIC)
      .digest('base64');

    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n');

    socket.setNoDelay(true);
    socket.write(responseHeaders);

    const client = {
      socket,
      matchId,
      alive: true,
      lastSentSeq: sinceSeq,
      replaying: true,
      pendingLive: [],
      closed: false,
    };

    this.addClient(client);

    const cleanup = () => {
      this.removeClient(client);
    };

    socket.on('error', cleanup);
    socket.on('close', cleanup);
    socket.on('end', cleanup);

    attachFrameParser(socket, {
      onPing: (payload) => {
        client.alive = true;
        this.safeWrite(client, encodePongFrame(payload));
      },
      onClose: () => {
        if (!client.closed) {
          this.safeWrite(client, encodeCloseFrame(1000));
          socket.end();
        }
        cleanup();
      },
      onText: (text) => {
        client.alive = true;
        this.handleClientMessage(client, text);
      },
    });

    // Replay every missed ball strictly in order BEFORE releasing live stream.
    // Defer to the next turn of the event loop so the 101 handshake flushes cleanly
    // before any WebSocket data frame arrives (required by some WS clients like undici).
    setImmediate(() => {
      if (!client.closed) {
        this.replayMissedBalls(client, sinceSeq);
      }
    });
  }

  replayMissedBalls(client, sinceSeq) {
    try {
      const missedRows = this.db
        .prepare('SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC')
        .all(client.matchId, sinceSeq);

      for (const row of missedRows) {
        if (client.closed) return;
        const formatted = formatBallPayload(row);
        if (formatted.seq <= client.lastSentSeq) continue;
        const msg = buildBallMessage({ matchId: client.matchId, ball: formatted, replayed: true });
        this.safeWrite(client, encodeTextFrame(JSON.stringify(msg)));
        client.lastSentSeq = formatted.seq;
      }

      // Flush any live balls that arrived mid-replay, strictly deduplicated by seq
      const pending = client.pendingLive;
      client.pendingLive = [];
      for (const item of pending) {
        if (client.closed) return;
        if (item.type === 'ball') {
          if (item.seq > client.lastSentSeq) {
            this.safeWrite(client, item.frame);
            client.lastSentSeq = item.seq;
          }
        } else {
          this.safeWrite(client, item.frame);
        }
      }

      client.replaying = false;

      // Send authoritative scoreboard snapshot & sync marker after replay completes
      const match = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(client.matchId);
      if (match && !client.closed) {
        const allBalls = this.db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(client.matchId);
        const summaries = this.db.prepare('SELECT * FROM innings_summaries WHERE match_id = ? ORDER BY innings ASC').all(client.matchId);
        const scoreboard = computeMatchScoreboard(match, allBalls, summaries);
        this.safeWrite(client, encodeTextFrame(JSON.stringify({
          type: 'snapshot',
          matchId: client.matchId,
          replayedCount: missedRows.length,
          lastSeq: Math.max(client.lastSentSeq, scoreboard.lastSeq),
          scoreboard,
        })));
      }
    } catch (err) {
      console.error('[ws] replay error:', err.message);
      client.replaying = false;
    }
  }

  handleClientMessage(client, text) {
    try {
      const msg = JSON.parse(text);
      if (msg.type === 'ping') {
        this.safeWrite(client, encodeTextFrame(JSON.stringify({ type: 'pong', ts: Date.now() })));
      } else if (msg.type === 'sync') {
        const since = Math.max(0, Number.parseInt(msg.since, 10) || 0);
        client.replaying = true;
        client.lastSentSeq = since;
        this.replayMissedBalls(client, since);
      }
    } catch {
      // ignore invalid JSON from client
    }
  }

  addClient(client) {
    if (!this.rooms.has(client.matchId)) {
      this.rooms.set(client.matchId, new Set());
    }
    this.rooms.get(client.matchId).add(client);
    this.totalClients += 1;
  }

  removeClient(client) {
    if (client.closed) return;
    client.closed = true;
    const room = this.rooms.get(client.matchId);
    if (room) {
      room.delete(client);
      if (room.size === 0) this.rooms.delete(client.matchId);
    }
    this.totalClients = Math.max(0, this.totalClients - 1);
  }

  safeWrite(client, frame) {
    if (client.closed || client.socket.destroyed || !client.socket.writable) return false;
    try {
      client.socket.write(frame);
      return true;
    } catch {
      this.removeClient(client);
      return false;
    }
  }

  publishEvent(event, { fromRedis = false } = {}) {
    if (!event || !event.matchId) return;

    // Fan out across instances via Redis pub/sub (G1)
    if (!fromRedis && this.redisBridge) {
      this.redisBridge.publish(event);
    }

    const room = this.rooms.get(event.matchId);
    if (!room || room.size === 0) return;

    const payloadObj = event.type === 'ball' ? buildBallMessage(event) : event;
    const frame = encodeTextFrame(JSON.stringify(payloadObj));

    for (const client of room) {
      if (client.closed) continue;
      if (client.replaying) {
        client.pendingLive.push({ type: event.type, seq: event.seq || 0, frame });
        continue;
      }
      if (event.type === 'ball') {
        if (event.seq > client.lastSentSeq) {
          this.safeWrite(client, frame);
          client.lastSentSeq = event.seq;
        }
      } else {
        this.safeWrite(client, frame);
      }
    }
  }

  getStats() {
    const rooms = {};
    for (const [matchId, clients] of this.rooms.entries()) {
      rooms[matchId] = clients.size;
    }
    return { totalClients: this.totalClients, rooms };
  }

  closeAll() {
    clearInterval(this.pingTimer);
    for (const clients of this.rooms.values()) {
      for (const client of clients) {
        this.safeWrite(client, encodeCloseFrame(1001));
        client.socket.destroy();
        client.closed = true;
      }
    }
    this.rooms.clear();
    this.totalClients = 0;
  }
}
