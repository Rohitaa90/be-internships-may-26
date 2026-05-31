# Scale Plan: 10k RPS Architecture

## Data Model & Indexes
- **signals** table: PRIMARY KEY (id), UNIQUE(idempotency_key), INDEX(user_id, created_at DESC)
- **rate_limit_tokens** table: PRIMARY KEY (user_id), with window_start_ms for O(1) sliding window resets
- Both tables use integer timestamps (milliseconds) for efficient comparisons
- SQLite WAL mode enabled for concurrent reads during writes

## Idempotency Across Instances
- Reliance on **database-level UNIQUE constraint** on `idempotency_key` ensures atomicity across all instances
- Any instance inserting with same key hits UNIQUE violation → returns cached result via `getByIdemKey()`
- **Survives restarts**: constraint is durable; no in-memory registry needed
- **Concurrency-safe**: SQLite transaction isolation prevents race conditions on concurrent inserts

## Rate Limiting Across Instances
- **Database-backed** rate_limit_tokens table (not in-memory)
- Each instance queries DB for user's token window; increments counter atomically
- 60-second rolling window: if `now > (window_start + 60000ms)`, reset to full allocation
- **No cross-instance coordination** needed; DB enforces consistency
- **Cleanup**: Lazy deletion on window reset; optional periodic VACUUM to reclaim space

## Connection Pooling & Caching
- **SQLite sync driver** (better-sqlite3): single connection per process, no pool overhead
- **For 10k RPS across N instances**:
  - Use N processes/containers, each with dedicated SQLite connection
  - Distribute load via reverse proxy (nginx, HAProxy) with round-robin or sticky sessions
- **In-memory signal caching** (future optimization):
  - LRU cache for frequently-queried user signals (cache on read)
  - Cache TTL: 5-10 seconds (trade-off: eventual consistency vs. freshness)
- **Database-level caching**: SQLite page cache (configured via PRAGMA cache_size) handles hot keys

## Horizontal Scaling Strategy
1. **Multi-process on single node** (0-2k RPS):
   - Spawn N = CPU cores processes, each with SQLite connection
   - Shared DB file (SQLite handles concurrent access via file locking)
   - Reverse proxy distributes requests across processes

2. **Multi-node with shared SQLite** (2-5k RPS):
   - Multiple servers, all reading/writing same SQLite DB (NFS, shared volume, or cloud storage)
   - **Bottleneck**: SQLite writer-lock on commits (~100 inserts/sec per DB)
   - Mitigate: batch commits, increase PRAGMA busy_timeout

3. **Migration to PostgreSQL** (5k+ RPS):
   - PostgreSQL supports native connection pooling (pgBouncer)
   - Horizontal write scalability via sharding (shard by user_id mod N)
   - UNIQUE(idempotency_key) per shard or global idempotency table
   - Replication for failover

## Observability (Logs/Metrics/Alerts)
- **Error tracking**: Log all 503 (DB unavailable), 429 (rate limit), and retry exhaustion events
- **Metrics to export** (Prometheus/StatsD):
  - `http_requests_total{endpoint,status}` — request volumes by endpoint & response code
  - `rate_limit_rejections{user_id}` — count of 429s per user
  - `db_retries{outcome}` — exponential backoff retry success/failure rates
  - `db_operation_duration_ms{operation}` — query latency (insert, select, etc.)
  - `idempotency_cache_hit_rate` — duplicate requests hitting existing records
- **Alerts**:
  - 5xx error rate > 1% → DB failure or retry exhaustion
  - Rate limit rejections spike > baseline → possible DDoS or misconfigured limit
  - DB operation latency p95 > 50ms → SQLite write-lock contention

## Failure Modes & Resilience

### DB Down
- **Retry logic** in signals.js: exponential backoff (100ms, 200ms, 400ms) + jitter
- 3 max attempts before 503 response
- **If all retries fail**: Return 503; client is responsible for retry (idempotency key protects duplicates)
- **Recovery**: Manually restart DB or failover to replica (if using PostgreSQL)

### Partial Outages (DB slow, not down)
- Retry logic with backoff waits; latency spikes but requests don't fail
- Monitor DB operation latency; if p95 > 100ms, trigger horizontal scale-out
- **Circuit breaker** (future): if error rate > threshold, skip retries and fail fast

### Rate Limit Window Desync
- Unlikely: sliding window resets are DB-driven, not time-based on client
- **Edge case**: clock skew across servers → use NTP to sync or DB timestamp (safer)

## 10k RPS Design Sketch

### Single-Node Baseline (0-500 RPS)
- 1 machine, 8 cores, 16GB RAM
- 4-8 Node.js processes (CPUs), reverse proxy
- SQLite DB on fast SSD (NVMe)
- Cost: ~$100-150/month (t3.large on AWS)

### Scale to 2k RPS
- 2-4 machines, same config
- Load balancer (ALB) distributes traffic
- Shared SQLite DB on EBS or managed storage
- **Bottleneck**: SQLite writer lock (commit rate ~100-200 inserts/sec max)
- **Mitigation**: Batch inserts in background, increase PRAGMA busy_timeout
- Cost: ~$400-600/month

### Scale to 5k RPS
- Migrate to PostgreSQL with connection pooling (pgBouncer)
- 3-4 DB nodes (primary + replicas)
- 8-12 app servers
- Add Redis for idempotency deduplication (faster than DB lookups)
- **Redis cluster**: 3-6 nodes, minimal replication overhead
- Cost: ~$1500-2500/month (managed RDS + app servers + Redis)

### Scale to 10k RPS
- PostgreSQL with horizontal sharding (4-8 shards) by user_id
- Global idempotency store (Redis Cluster) for dedup across shards
- 16-20 app servers (multi-region if needed for latency)
- CDN + API Gateway for request routing
- **Data**: ~50GB/month at 10k RPS (assuming ~1KB per signal)
- Cost: ~$3000-5000/month (sharded DB + app servers + caching tier)

### Further Optimizations
- **Caching layer**: nginx (request-level) + Redis (data-level)
- **Rate limit store**: Redis instead of DB (microsecond lookups)
- **Async writes**: Background worker queue for non-critical operations
- **Compression**: Gzip payload; store in compressed format if payload > 1KB
- **Timestream DB**: For analytics on signal volume/types (separate cluster)
