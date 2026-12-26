# Krikbuzz Live

A real-time, mobile-first cricket match centre with WebSocket replay, over predictions, AI-moderated fan chat, grounded AI commentary & Q&A, innings summaries, offline PWA scorecard, wicket push alerts, and voice "Ask the match".

Built on **Node.js 24** with **zero mandatory npm dependencies** (`node:http`, `node:sqlite`, `node:crypto`, custom RFC 6455 WebSocket hub, built-in RESP2 Redis Pub/Sub client, native `fetch` LLM transport, and `node:test`).

## Quick Start

```bash
cp .env.example .env   # optional; omit to run with built-in defaults
npm start
# Open http://localhost:3000
```

Run all tests (unit + HTTP/WS contract + 50-client realtime & replay benchmark):

```bash
npm test
```

### Test Logins & Roles
- **Admin (seeded automatically):** `admin@krikbuzz.live` / `Admin@12345` (override via `ADMIN_EMAIL` / `ADMIN_PASSWORD`). Admin can trigger `POST /api/matches/:id/simulate`.
- **Fan:** No hardcoded fan account — use the **Sign up** tab in the UI or `POST /api/auth/signup`. Public signup always assigns the `fan` role.

## Optional AI & Scaling Configuration

Copy `.env.example` to `.env` (or pass env vars directly):

- **AI Providers** (`GEMINI_API_KEY`, `GROQ_API_KEY`, or `OPENROUTER_API_KEY`):
  - When unset, Krikbuzz Live automatically runs a strictly grounded deterministic engine for commentary, "Ask the match" Q&A, abuse moderation, and innings summaries so tests and demos never break.
  - When set, LLM outputs are **never** allowed to block the live ball feed and pass through a **numeric grounding verifier** (`verifyGroundedNumbers`) to prevent hallucinated stats.
- **Horizontal Scaling (G1)** — 2 instances + Redis Pub/Sub + Nginx:
  ```bash
  docker compose up --build
  ```
  `app1` runs the ball simulator and publishes events on `krikbuzz:events` via Redis Pub/Sub (`src/redis-pubsub.js`). `app2` receives them and fans out to its connected WebSocket fans with zero duplicate delivery.

## API & WebSocket Contract

| Method / Protocol | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/api/health` | Public | `{ "status": "ok" }` |
| `POST` | `/api/auth/signup` | Public | `{ email, password, name }` → `{ token, user }` (always `fan`) |
| `POST` | `/api/auth/login` | Public | `{ email, password }` → `{ token, user }` |
| `GET` | `/api/matches` | Public | Lists live `demo` match and classic fixture |
| `GET` | `/api/matches/:id` | Public | Full scoreboard, crease batters, bowler, over chart, summaries |
| `GET` | `/api/matches/:id/balls?since=<seq>` | Public | `{ balls: [...] }` strictly after `seq`, ascending |
| `WS` | `/ws?matchId=<id>&since=<seq>` | Public | Replays missed balls in order, then streams live `{ type: "ball", seq, ... }` |
| `POST` | `/api/matches/:id/predictions` | Bearer | `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`); locks when over starts (409), 1 per fan/over (409) |
| `GET` | `/api/matches/:id/leaderboard` | Public | Live ranked prediction points (10 exact, 3 adjacent, 0 miss) |
| `POST` | `/api/matches/:id/chat` | Bearer | `{ text }`; rate-limited 5 msgs / 10s (429); AI moderation blocks abuse (422) |
| `GET` | `/api/matches/:id/chat` | Public | Recent match chat history |
| `POST` | `/api/matches/:id/ask` | Public | `{ question }` → `{ answer, source, grounded }` strictly from stored DB |
| `POST` | `/api/matches/:id/simulate` | **Admin** | Steps demo ball (401/403 enforced for non-admins) |

## Architecture

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the system diagram, SQLite data model (ER diagram & constraints), lossless WebSocket replay flow, AI grounding pipeline, and trade-offs.

## Feature Status

| Feature | Status | Notes |
|---|---|---|
| **M1 Auth & Roles** | ✅ Done | `scrypt` salted hashes, `timingSafeEqual`, HMAC-SHA256 JWTs, server-enforced `fan`/`admin`. |
| **M2 Live Feed & Data Model** | ✅ Done | SQLite WAL persistence, monotonic `seq` per match (preserved across match loops), legal-ball-only overs, extras, strike rate, economy, run rate. |
| **M3 Realtime & Replay** | ✅ Done | Pre-encoded RFC 6455 broadcast frames; replay-before-live queue eliminates gaps and duplicates on reconnect. |
| **M4 Predictions & Leaderboard** | ✅ Done | Pre-over locking (`409`), unique DB constraint per fan/over/round (`409`), auto-scoring (10 exact, 3 adjacent), live leaderboard broadcast. |
| **M5 Fan Chat** | ✅ Done | Realtime broadcast, sliding-window rate limit (5 / 10s → `429`, in-memory per process), AI + obfuscation-aware moderation (→ `422`). |
| **M6 AI Features** | ✅ Done (fallback ready) | Non-blocking one-line commentary per ball; grounded "Ask the match" with numeric verification and out-of-scope refusal. Falls back to deterministic engine when no LLM API key is set. |
| **M7 Product Quality** | ✅ Done | Mobile-first dark stadium UI, accessible ARIA tabs/skip-link/focus states, loading/empty/error states, SVG over chart. |
| **G1 Scaling** | ✅ Done | Built-in RESP2 Redis Pub/Sub bridge + `docker-compose.yml` for 2 instances behind Nginx. |
| **G2 Innings Summary** | ✅ Done | Grounded summary with 3 highlights generated and broadcast automatically when an innings ends. |
| **Bonus 1: Offline PWA Scorecard** | ✅ Done | `manifest.json`, `sw.js`, and local snapshot cache. |
| **Bonus 2: Wicket Push Notifications** | ⚠️ Partial | Browser Notification API + Service Worker alerts toggle + in-app toast banner (no server-side VAPID background push relay). |
| **Bonus 3: Voice "Ask the match"** | ✅ Done | Web Speech API mic input + optional read-aloud (`SpeechSynthesis`). |

## AI Usage Log

Core architecture, database schema, statistical calculations, WebSocket replay logic, authentication, prediction scoring, and UI design were written and verified manually. AI was used selectively to speed up specific tasks and power the app's grounded AI features.

### Development Assistance (Limited & Human-Reviewed)

| Area | Primary Owner | AI Assistance | Human Verification |
|---|---|---|---|
| **Core Backend & Realtime** (`server.js`, `db.js`, `stats.js`, `ws-hub.js`, `auth.js`) | Human-authored | Minor syntax/edge-case lookup | Built, reviewed, and verified with `npm test` (unit, HTTP/WS contract, and 50-client load test). |
| **Debugging & Code Cleanup** | Human-led | Assisted with spotting edge cases, refining code structure, and resolving implementation issues faster | Tested fixes locally and confirmed behavior on the live Railway deployment. |
| **Docs & Pre-Submission Audit** | Human-led | Helped format `README.md`, draft the `ARCHITECTURE.md` diagram, and run a checklist review | Verified repo contents, `.env` exclusion, and live URL manually. |

### In-App AI Features (Grounded & Restricted)

1. **Ball-by-Ball Commentary:** Optional LLM generation for short, engaging commentary based strictly on stored match events (falls back to deterministic templates if no API key is configured).
2. **Match Q&A ("Ask the match"):** Structured prompts constrained to verified match statistics from `src/stats.js`, with out-of-scope refusal.
3. **Innings Summary Generation:** Generates brief end-of-innings summaries and key highlights from actual innings data.
4. **Accuracy & Validation:** All statistical calculations run in deterministic application logic (`src/stats.js`). LLM outputs pass through `verifyGroundedNumbers` to block invented numbers and fall back cleanly when unverified.

**Limitations:** AI responses are restricted strictly to available match data; no external web data or career stats are used.

## Walkthrough Deep-Dive Notes

### 1. How a reconnecting fan gets every missed ball (without duplicates or drops)
Every delivery receives a strictly increasing integer `seq` inside SQLite (`UNIQUE(match_id, seq)`). Even when the demo match finishes and loops to a new `round`, `seq` **never resets**.
When a fan reconnects to `/ws?matchId=demo&since=<lastSeq>`:
1. `WebSocketHub` registers the socket in `replaying = true` mode with a `pendingLive` buffer.
2. It queries `SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC` and writes every missed ball in order, advancing `client.lastSentSeq`.
3. Any live ball published mid-replay is pushed into `pendingLive` instead of jumping ahead of the replay.
4. Once replay completes, `pendingLive` is drained with strict deduplication (`ball.seq > client.lastSentSeq`), then `replaying = false` and a `snapshot` frame confirms sync.

### 2. How we stop the AI from inventing stats
1. **Single source of truth**: Every stat (runs, wickets, overs, strike rate, economy, fall of wickets, extras) is derived deterministically from raw stored `balls` rows in `src/stats.js`.
2. **Out-of-scope guardrail**: Questions about weather, ticket prices, salaries, future matches, career history, or off-field topics return an explicit refusal immediately before any LLM call.
3. **Closed-context prompting**: The LLM only receives the compact verified `MATCH_STATS` JSON with zero web/memory freedom.
4. **Numeric grounding verifier**: Before returning any LLM-generated answer, commentary, or innings summary, `verifyGroundedNumbers` extracts every number from the output and checks it against the numbers in `MATCH_STATS`. Any unverified number causes immediate fallback to the deterministic DB-derived answer.

### 3. What breaks first at 100,000 concurrent fans
In approximate order of failure:
1. **Single Node process file descriptors & memory/event-loop fan-out**: At 100k open sockets, OS `ulimit` and serial `socket.write()` calls inside one event loop cause tail latency spikes (>1s) on wickets/boundaries. *Fix*: shard WS gateways horizontally across ~10–20 instances behind an L4/L7 LB with Redis/NATS Pub/Sub fanning out to gateway nodes (and local fan-out capped ~5–10k conns/process).
2. **SQLite write lock & single-file replay reads**: Concurrent chat writes + prediction writes + 100k simultaneous reconnect replays (`SELECT ... WHERE seq > ?`) after a brief network blip would saturate SQLite. *Fix*: move persistent writes to **Postgres** (with read replicas/connection pooling) and serve hot ball replay buffers (`since=<seq>`) from **Redis Streams / in-memory ring buffer** per match!
3. **Thundering herd on reconnect**: When a cellular tower flaps during a wicket, tens of thousands reconnect in the same second. *Fix*: client jittered exponential backoff (already started in `app.js`), CDN-cached HTTP snapshots for `/api/matches/:id`, and sliding-window replay from RAM/Redis instead of DB.
4. **In-memory rate limiter**: `SlidingWindowRateLimiter` is per-process today. *Fix*: move rate limiting to Redis (`ZSET` or Lua token bucket) so users can't multiply their quota across instances.
5. **LLM API rate limits / cost**: Never call an LLM per fan or per replayed ball. Commentary and innings summaries are generated **once per ball/innings** asynchronously and fanned out to all 100k fans.
