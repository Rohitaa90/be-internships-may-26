import { insertSignal, getByIdemKey, listSignals } from './db.js';
import { checkAndConsume } from './rateLimit.js';

function nowMs(){ return Date.now(); }

async function retryWithBackoff(fn, maxAttempts = 3) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return fn();
    } catch (e) {
      if (e.code !== 'SQLITE_BUSY' || attempt === maxAttempts) {
        throw e;
      }
      // Exponential backoff with jitter: 100ms * 2^(attempt-1) + jitter
      const baseDelay = 100 * Math.pow(2, attempt - 1);
      const jitter = Math.random() * 0.4 * baseDelay - 0.2 * baseDelay; // ±20%
      const delay = baseDelay + jitter;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export async function postSignal(req, reply) {
  const idem = req.headers['idempotency-key'] || null;
  const { userId, type, payload } = req.body || {};
  if (!userId || !type || typeof payload === 'undefined') {
    return reply.code(400).send({ error: 'invalid_body' });
  }

  const { ok, remaining, resetMs } = checkAndConsume(userId, nowMs());
  if (!ok) return reply.code(429).send({ error: 'rate_limited', remaining, resetMs });

  if (idem) {
    const existing = getByIdemKey(idem);
    if (existing) return reply.send(existing);
  }

  try {
    const t = nowMs();
    const info = await retryWithBackoff(() => insertSignal(userId, type, payload, idem, t));
    return reply.send({ id: info.lastInsertRowid, userId, type, payload: String(payload), idempotencyKey: idem, createdAt: t });
  } catch (e) {
    req.log.error({ err: e, ctx: 'insertSignal' });
    return reply.code(503).send({ error: 'db_unavailable' });
  }
}

export async function getSignals(req, reply) {
  const { userId, limit = 20 } = req.query || {};
  if (!userId) return reply.code(400).send({ error: 'missing_userId' });
  const lim = Math.min(Number(limit) || 20, 100);
  try {
    const rows = listSignals(userId, lim);
    return reply.send({ items: rows });
  } catch (e) {
    req.log.error({ err: e, ctx: 'listSignals' });
    return reply.code(503).send({ error: 'db_unavailable' });
  }
}
