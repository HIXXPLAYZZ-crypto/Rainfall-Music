# Operations, Backups & Scaling

## Backups, Restore & Updates

Sonata ships an operational CLI at [scripts/ops.mjs](../scripts/ops.mjs):

- **Backup** (dumps PostgreSQL in custom format + `/media` spool tarball into `backups/<timestamp>/`):
  ```bash
  node scripts/ops.mjs backup
  ```
- **Restore** (stops bot, verifies dump integrity, restores `/media` and PostgreSQL transactionally, restarts bot):
  ```bash
  node scripts/ops.mjs restore backups/<timestamp> --confirm-replace
  ```
- **Zero-Data-Loss Rolling Update**:
  ```bash
  node scripts/ops.mjs update
  ```
  This creates a backup first, pulls updated Postgres/Redis/Lavalink images, rebuilds `bot`, and restarts it cleanly.

## Database Migrations

```bash
pnpm generate          # Regenerate Prisma Client after schema changes
pnpm exec prisma validate
pnpm migrate           # Apply pending migrations in production (prisma migrate deploy)
```

## Observability (Prometheus & Grafana)

Telemetry server binds to `METRICS_HOST:METRICS_PORT` (`127.0.0.1:9091` natively, `0.0.0.0:9091` in Docker):

- `GET /healthz` — Liveness probe (`200 alive`).
- `GET /readyz` — Readiness probe (`200 ready` only when Discord gateway, Redis, PostgreSQL, and >=1 Lavalink node are ready; otherwise `503`).
- `GET /metrics` — Prometheus exposition format including:
  - `sonata_guilds`, `sonata_players`, `sonata_nodes`, `sonata_voice`, `sonata_queued_tracks`
  - `sonata_operation_seconds` histogram (`command`, `search`, `transition`)
  - `sonata_commands_total{command,outcome}`
  - `sonata_cache_events_total{cache,result}` (`resolver`, `redis`)
  - `sonata_reconnects_total{kind}` (`node`, `voice`)
  - `sonata_failures_total{subsystem}`
  - Default Node.js process metrics (event-loop lag, RSS, GC, CPU)

Grafana provisioning in `infrastructure/grafana/` automatically loads Prometheus datasource and [sonata.json](../infrastructure/grafana/dashboards/sonata.json); alerts are defined in [infrastructure/prometheus/alerts.yml](../infrastructure/prometheus/alerts.yml).

## Horizontal Scaling & Sharding

- Each worker process sets `SHARD_ID` (`0..N-1`) and `SHARD_COUNT` (`N`).
- `ShardOwnership` (`packages/core/ownership.ts`) locks `owner:<appId>:<shardId>` via PostgreSQL `pg_try_advisory_lock` and verifies `Deployment.shardCount` matches across all workers.
- Guild ownership is computed deterministically via Discord's shard formula: `(BigInt(guildId) >> 22n) % BigInt(shardCount) === shardId`, preventing two workers from simultaneously controlling the same guild.
- **Offline Resharding**: Stop all workers, update `SHARD_COUNT` in all worker configs and `Deployment` table, then start the new shard pool.
