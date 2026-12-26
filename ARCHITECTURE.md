# Krikbuzz Live — Architecture

This document describes the system architecture, data model, realtime replay design, AI grounding pipeline, and key engineering trade-offs for **Krikbuzz Live**.

## System Diagram

```mermaid
flowchart TB
    Client["Browser / Mobile PWA\n(public/index.html, app.js, sw.js)"]
    LB["Nginx Load Balancer\n(nginx.conf — optional G1 cluster)"]

    subgraph App["Node.js App Server (src/server.js)"]
        Router["HTTP Router & Static Server\n(src/router.js)"]
        Auth["Auth & Roles\n(src/auth.js — scrypt + HMAC JWT)"]
        WS["Custom RFC 6455 WebSocket Hub\n(src/ws-hub.js)"]
        Sim["Match Simulator\n(src/simulator.js)"]
        Stats["Deterministic Stats Engine\n(src/stats.js)"]
        Pred["Predictions & Scoring\n(src/predictions.js)"]
        Chat["Fan Chat & Rate Limiter\n(src/chat.js)"]
        AI["Grounded AI Engine\n(src/ai.js)"]
    end

    DB[("SQLite (WAL mode)\nnode:sqlite\n(src/db.js)")]
    Redis[("Redis Pub/Sub\n(src/redis-pubsub.js)\noptional G1")]
    LLM["Optional LLM Provider\nGemini / Groq / OpenRouter"]

    Client -- "REST /api/*" --> LB
    Client -- "WS /ws?matchId=...&since=..." --> LB
    LB --> Router
    LB --> WS

    Router --> Auth
    Router --> Stats
    Router --> Pred
    Router --> Chat
    Router --> AI
    Router --> Sim

    Sim --> Stats
    Sim --> Pred
    Sim --> AI
    Sim --> DB
    Sim -- "publishEvent" --> WS

    Chat --> AI
    Chat --> DB
    Chat -- "publishEvent" --> WS

    Pred --> DB
    Stats --> DB
    Auth --> DB
    WS -- "replay since seq" --> DB

    WS <-. "krikbuzz:events (optional)" .-> Redis
    AI -. "async fetch + verify (optional)" .-> LLM
```

### Single-Instance vs. Multi-Instance (G1)
- **Single instance (default / Railway):** One Node.js process runs the HTTP server, WebSocket hub, match simulator, and SQLite database (`WAL` mode).
- **Horizontal scaling (`docker-compose.yml`):** `app1` runs with `SIMULATOR_ENABLED=true` and publishes match/chat/leaderboard events to Redis channel `krikbuzz:events` via a built-in RESP2 client (`src/redis-pubsub.js`). `app2` runs with `SIMULATOR_ENABLED=false`, subscribes to Redis, and fans events out to its own connected WebSocket clients.

---

## Data Model (`src/db.js`)

SQLite is configured with `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, and `PRAGMA busy_timeout = 5000`. All stats (runs, wickets, overs, strike rate, economy, run rate, fall of wickets) are derived deterministically from the `balls` table rather than stored as mutable counters.

```mermaid
erDiagram
    users ||--o{ predictions : places
    users ||--o{ chat_messages : sends
    users ||--o{ push_subscriptions : registers
    matches ||--o{ balls : records
    matches ||--o{ predictions : tracks
    matches ||--o{ chat_messages : hosts
    matches ||--o{ innings_summaries : summarizes

    users {
        int id PK
        text email UK
        text name
        text password_hash
        text role "fan | admin"
        text created_at
    }

    matches {
        text id PK
        text title
        text short_title
        text team_a
        text team_b
        text venue
        text format
        int overs_per_innings
        text status "upcoming | live | innings_break | completed"
        int current_round
        int current_innings
        text batting_team
        text bowling_team
        int target
        text result_text
        int is_demo
    }

    balls {
        int id PK
        text match_id FK
        int round
        int seq "UNIQUE(match_id, seq)"
        int innings "1 | 2"
        int over_num
        int ball_in_over
        text over_label
        text batsman
        text non_striker
        text bowler
        int runs_bat
        text extra_type "wide | noball | bye | legbye"
        int runs_extra
        int runs_total
        int is_legal
        int is_wicket
        text wicket_type
        text dismissed_batter
        text commentary
        text commentary_source
    }

    predictions {
        int id PK
        text match_id FK
        int round
        int user_id FK
        int innings "1 | 2"
        int over_num
        text bucket "0-5 | 6-10 | 11+"
        text status "pending | scored"
        int actual_runs
        text actual_bucket
        int points "10 | 3 | 0"
    }

    chat_messages {
        int id PK
        text match_id FK
        int user_id FK
        text user_name
        text user_role
        text text
        text created_at
    }

    innings_summaries {
        int id PK
        text match_id FK
        int round
        int innings "1 | 2"
        text batting_team
        text score_text
        text summary
        text highlights_json
        text source
    }

    push_subscriptions {
        int id PK
        int user_id FK
        text match_id
        text endpoint UK
        text keys_json
    }
```

### Key Indexes & Constraints
- `balls`: `UNIQUE(match_id, seq)` guarantees gap-free, strictly monotonic ordering per match (even across demo match loops). Indexed on `(match_id, seq)` for fast replay and `(match_id, round, innings, over_num)` for over aggregation.
- `predictions`: `UNIQUE(match_id, round, user_id, innings, over_num)` enforces one prediction per fan per over in the database itself (returning HTTP `409` on duplicates).
- `chat_messages`: Indexed on `(match_id, id DESC)` for fast recent history queries.
- `innings_summaries`: `UNIQUE(match_id, round, innings)` ensures each completed innings generates one summary.

---

## Core Design Flows

### 1. Lossless WebSocket Replay (`src/ws-hub.js`)
When a client connects to `/ws?matchId=<id>&since=<lastSeq>`:
1. The socket is registered with `replaying = true` and a `pendingLive` queue.
2. Missed deliveries are queried from SQLite (`WHERE match_id = ? AND seq > ? ORDER BY seq ASC`) and sent in order, advancing `client.lastSentSeq`.
3. Any live delivery arriving while replay is in progress is appended to `pendingLive` instead of overtaking replayed events.
4. Once replay finishes, `pendingLive` is drained with deduplication (`ball.seq > client.lastSentSeq`), `replaying` becomes `false`, and a `snapshot` frame confirms sync.

### 2. Grounded AI Pipeline (`src/ai.js`)
1. **Single source of truth:** `src/stats.js` computes all numbers from raw `balls` rows.
2. **Scope guardrail:** Off-topic questions (weather, tickets, salaries, future games, career history) are refused before calling any LLM.
3. **Closed-context prompting:** When an API key is configured, the LLM receives only the compact `MATCH_STATS` JSON.
4. **Numeric grounding verifier:** `verifyGroundedNumbers` checks every number in an LLM response against `MATCH_STATS`; any unverified number triggers fallback to the deterministic DB-derived engine.
5. **Non-blocking feed:** Commentary generation never blocks live ball delivery.

---

## Trade-offs & Production Scaling Limits

| Area | Current Choice | Why | Trade-off / Production Upgrade Path |
|---|---|---|---|
| **Runtime & Dependencies** | Zero-dependency Node.js 24 (`node:http`, `node:sqlite`, `node:crypto`, custom WS/RESP2) | Instant startup, small image, no supply-chain bloat | Custom RFC 6455 WS and RESP2 clients lack advanced features (compression, Sentinel/Cluster, TLS). At scale, adopt battle-tested libraries (`ws`/`uWebSockets.js`, `ioredis`). |
| **Database** | SQLite in WAL mode | Zero-ops persistence with atomic `UNIQUE` constraints and fast local reads | Single-writer lock limits horizontal scaling across separate hosts. Move to **PostgreSQL** with read replicas and serve hot replay windows from **Redis Streams**. |
| **Rate Limiting** | In-memory `SlidingWindowRateLimiter` | Simple, fast, zero external dependency for single instance | Not shared across multiple app instances. Move to Redis (`ZSET` / Lua token bucket) in a multi-instance deployment. |
| **AI Fallback** | Deterministic template/grounded engine when LLM keys are unset | Keeps demos, tests, and live feed working even if quota is hit or keys are omitted | Less natural phrasing than a live LLM, but guaranteed 100% grounded and zero latency. |
| **Push Notifications** | Browser Notification API + Service Worker + in-app toast | Works out of the box without managing VAPID keys or a push relay | True background push when the tab is completely closed requires VAPID keys and a Web Push sender service. |
| **Single-Process Fan-out** | Pre-encoded WS frames broadcast from one event loop | Very fast for hundreds to low thousands of fans | At ~100k concurrent sockets, OS `ulimit` and serial `socket.write()` tail latency become bottlenecks. Shard WS gateways behind an L4/L7 LB with Redis/NATS Pub/Sub. |
