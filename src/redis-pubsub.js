import net from 'node:net';
import tls from 'node:tls';

function encodeCommand(args) {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    const str = String(arg);
    const bytes = Buffer.byteLength(str, 'utf8');
    out += `$${bytes}\r\n${str}\r\n`;
  }
  return out;
}

class RespParser {
  constructor(onMessage) {
    this.buf = Buffer.alloc(0);
    this.onMessage = onMessage;
  }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (true) {
      const parsed = this.parseValue(0);
      if (!parsed) break;
      this.buf = this.buf.subarray(parsed.nextOffset);
      this.onMessage(parsed.value);
    }
  }

  readLine(offset) {
    const idx = this.buf.indexOf('\r\n', offset);
    if (idx === -1) return null;
    return { line: this.buf.subarray(offset, idx).toString('utf8'), next: idx + 2 };
  }

  parseValue(offset) {
    if (offset >= this.buf.length) return null;
    const prefix = String.fromCharCode(this.buf[offset]);
    if (prefix === '+' || prefix === '-' || prefix === ':') {
      const res = this.readLine(offset + 1);
      if (!res) return null;
      return { value: prefix === ':' ? Number(res.line) : res.line, nextOffset: res.next };
    }
    if (prefix === '$') {
      const res = this.readLine(offset + 1);
      if (!res) return null;
      const len = Number.parseInt(res.line, 10);
      if (len === -1) return { value: null, nextOffset: res.next };
      const end = res.next + len;
      if (this.buf.length < end + 2) return null;
      return { value: this.buf.subarray(res.next, end).toString('utf8'), nextOffset: end + 2 };
    }
    if (prefix === '*') {
      const res = this.readLine(offset + 1);
      if (!res) return null;
      const count = Number.parseInt(res.line, 10);
      if (count === -1) return { value: null, nextOffset: res.next };
      const arr = [];
      let cursor = res.next;
      for (let i = 0; i < count; i++) {
        const item = this.parseValue(cursor);
        if (!item) return null;
        arr.push(item.value);
        cursor = item.nextOffset;
      }
      return { value: arr, nextOffset: cursor };
    }
    return null;
  }
}

function createRedisSocket(urlStr) {
  const parsed = new URL(urlStr);
  const port = Number(parsed.port || 6379);
  const host = parsed.hostname || '127.0.0.1';
  const isTls = parsed.protocol === 'rediss:';
  const socket = isTls
    ? tls.connect({ host, port, servername: host })
    : net.createConnection({ host, port });
  socket.setNoDelay(true);
  if (parsed.password) {
    const args = parsed.username
      ? ['AUTH', decodeURIComponent(parsed.username), decodeURIComponent(parsed.password)]
      : ['AUTH', decodeURIComponent(parsed.password)];
    socket.write(encodeCommand(args));
  }
  return socket;
}

export class RedisPubSubBridge {
  constructor({ redisUrl, instanceId, channel = 'krikbuzz:events', onRemoteEvent }) {
    this.redisUrl = redisUrl;
    this.instanceId = instanceId;
    this.channel = channel;
    this.onRemoteEvent = onRemoteEvent || (() => {});
    this.pub = null;
    this.sub = null;
    this.connected = false;
    this.closed = false;
  }

  async connect() {
    if (!this.redisUrl) return false;
    try {
      this.pub = createRedisSocket(this.redisUrl);
      this.sub = createRedisSocket(this.redisUrl);
      this.pub.on('error', (err) => console.warn('[redis:pub]', err.message));
      this.sub.on('error', (err) => console.warn('[redis:sub]', err.message));

      const parser = new RespParser((msg) => {
        if (Array.isArray(msg) && msg[0] === 'message' && msg[1] === this.channel) {
          try {
            const payload = JSON.parse(msg[2]);
            if (payload && payload.origin !== this.instanceId && payload.event) {
              this.onRemoteEvent(payload.event);
            }
          } catch {
            // ignore malformed payload
          }
        }
      });

      this.sub.on('data', (chunk) => parser.push(chunk));
      this.sub.on('connect', () => {
        this.sub.write(encodeCommand(['SUBSCRIBE', this.channel]));
      });

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Redis connection timed out')), 3000);
        this.pub.once('connect', () => {
          clearTimeout(timer);
          this.connected = true;
          resolve();
        });
        this.pub.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      console.log(`[redis] Pub/Sub connected on ${this.channel} (${this.instanceId})`);
      return true;
    } catch (err) {
      console.warn(`[redis] Disabled (failed to connect): ${err.message}`);
      this.close();
      return false;
    }
  }

  publish(event) {
    if (!this.connected || !this.pub || this.pub.destroyed || this.closed) return;
    try {
      const data = JSON.stringify({ origin: this.instanceId, event });
      this.pub.write(encodeCommand(['PUBLISH', this.channel, data]));
    } catch {
      // ignore transient write error
    }
  }

  close() {
    this.closed = true;
    this.connected = false;
    if (this.pub && !this.pub.destroyed) this.pub.destroy();
    if (this.sub && !this.sub.destroyed) this.sub.destroy();
  }
}
