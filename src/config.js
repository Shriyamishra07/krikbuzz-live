import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function detectProvider() {
  const explicit = (process.env.LLM_PROVIDER || '').trim().toLowerCase();
  if (explicit === 'none') return 'none';
  if (explicit) return explicit;
  if (process.env.GEMINI_API_KEY) return 'gemini';
  if (process.env.GROQ_API_KEY) return 'groq';
  if (process.env.OPENROUTER_API_KEY) return 'openrouter';
  return 'none';
}

export function loadConfig(overrides = {}) {
  const provider = overrides.llmProvider ?? detectProvider();
  return {
    port: overrides.port ?? intEnv('PORT', 3000),
    host: overrides.host ?? (process.env.HOST || '0.0.0.0'),
    dbPath: overrides.dbPath ?? (process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.join(ROOT_DIR, 'data', 'krikbuzz.db')),
    jwtSecret: overrides.jwtSecret ?? (process.env.JWT_SECRET || crypto.createHash('sha256').update(`krikbuzz-dev-${ROOT_DIR}`).digest('hex')),
    tokenTtlSeconds: overrides.tokenTtlSeconds ?? intEnv('TOKEN_TTL_SECONDS', 86400),
    adminEmail: overrides.adminEmail ?? (process.env.ADMIN_EMAIL || 'admin@krikbuzz.live').toLowerCase(),
    adminPassword: overrides.adminPassword ?? (process.env.ADMIN_PASSWORD || 'Admin@12345'),
    adminName: overrides.adminName ?? (process.env.ADMIN_NAME || 'Match Admin'),
    simulatorEnabled: overrides.simulatorEnabled ?? (process.env.SIMULATOR_ENABLED !== 'false'),
    simulatorIntervalMs: overrides.simulatorIntervalMs ?? intEnv('SIMULATOR_INTERVAL_MS', 2500),
    demoOversPerInnings: overrides.demoOversPerInnings ?? intEnv('DEMO_OVERS_PER_INNINGS', 10),
    inningsBreakMs: overrides.inningsBreakMs ?? intEnv('INNINGS_BREAK_MS', 4000),
    matchLoopDelayMs: overrides.matchLoopDelayMs ?? intEnv('MATCH_LOOP_DELAY_MS', 6000),
    chatRateLimitMax: overrides.chatRateLimitMax ?? intEnv('CHAT_RATE_LIMIT_MAX', 5),
    chatRateLimitWindowMs: overrides.chatRateLimitWindowMs ?? intEnv('CHAT_RATE_LIMIT_WINDOW_MS', 10000),
    llmProvider: provider,
    geminiApiKey: overrides.geminiApiKey ?? (process.env.GEMINI_API_KEY || ''),
    geminiModel: overrides.geminiModel ?? (process.env.GEMINI_MODEL || 'gemini-3.8-flash'),
    groqApiKey: overrides.groqApiKey ?? (process.env.GROQ_API_KEY || ''),
    groqModel: overrides.groqModel ?? (process.env.GROQ_MODEL || 'llama-3.3-70b-versatile'),
    openrouterApiKey: overrides.openrouterApiKey ?? (process.env.OPENROUTER_API_KEY || ''),
    openrouterModel: overrides.openrouterModel ?? (process.env.OPENROUTER_MODEL || 'google/gemini-3.8-flash-001'),
    llmTimeoutMs: overrides.llmTimeoutMs ?? intEnv('LLM_TIMEOUT_MS', 5000),
    redisUrl: overrides.redisUrl ?? (process.env.REDIS_URL || ''),
    instanceId: overrides.instanceId ?? (process.env.INSTANCE_ID || `inst-${crypto.randomBytes(3).toString('hex')}`),
    publicDir: path.join(ROOT_DIR, 'public'),
  };
}
