import { checkAndConsumeRateLimit } from './db.js';

const DEFAULT_LIMIT = Number(process.env.RATE_LIMIT_PER_MIN || 5);

export function checkAndConsume(userId, nowMs = Date.now()) {
  return checkAndConsumeRateLimit(userId, DEFAULT_LIMIT, nowMs);
}
