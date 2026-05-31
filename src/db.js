import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

const dbPath = process.env.DATABASE_URL || './data/signals.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);

// schema
db.exec(`
CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_created ON signals(user_id, created_at);
CREATE TABLE IF NOT EXISTS rate_limit_tokens (
  user_id TEXT PRIMARY KEY,
  token_count INTEGER NOT NULL,
  window_start_ms INTEGER NOT NULL
);
`);

// failure simulation
function maybeFail() {
  const rate = Number(process.env.DB_FAIL_RATE || 0);
  if (rate > 0 && Math.random() < rate) {
    const err = new Error('simulated_db_failure');
    err.code = 'SQLITE_BUSY';
    throw err;
  }
}

export function insertSignal(userId, type, payload, idemKey, nowMs) {
  maybeFail();
  const stmt = db.prepare(
    'INSERT INTO signals (user_id, type, payload, idempotency_key, created_at) VALUES (?,?,?,?,?)'
  );
  return stmt.run(userId, type, String(payload), idemKey || null, nowMs);
}

export function getByIdemKey(idemKey) {
  maybeFail();
  const stmt = db.prepare(
    'SELECT id, user_id as userId, type, payload, idempotency_key as idempotencyKey, created_at as createdAt FROM signals WHERE idempotency_key = ?'
  );
  return stmt.get(idemKey);
}

export function listSignals(userId, limit) {
  maybeFail();
  const stmt = db.prepare(
    'SELECT id, user_id as userId, type, payload, idempotency_key as idempotencyKey, created_at as createdAt FROM signals WHERE user_id = ? ORDER BY created_at DESC LIMIT ?'
  );
  return stmt.all(userId, limit);
}

export function checkAndConsumeRateLimit(userId, limitsPerMin, nowMs) {
  maybeFail();
  const WINDOW_MS = 60_000;
  
  // Get current rate limit entry
  const getStmt = db.prepare('SELECT token_count, window_start_ms FROM rate_limit_tokens WHERE user_id = ?');
  let entry = getStmt.get(userId);
  
  // Reset window if expired
  if (!entry || nowMs - entry.window_start_ms >= WINDOW_MS) {
    entry = { token_count: 0, window_start_ms: nowMs };
  }
  
  // Check if limit exceeded
  const ok = entry.token_count < limitsPerMin;
  
  // Update token count
  const updateStmt = db.prepare(
    'INSERT INTO rate_limit_tokens (user_id, token_count, window_start_ms) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET token_count = excluded.token_count, window_start_ms = excluded.window_start_ms'
  );
  updateStmt.run(userId, entry.token_count + 1, entry.window_start_ms);
  
  const remaining = Math.max(limitsPerMin - entry.token_count - 1, 0);
  const resetMs = entry.window_start_ms + WINDOW_MS;
  
  return { ok, remaining, resetMs };
}
