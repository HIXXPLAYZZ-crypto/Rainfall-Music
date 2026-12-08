# Operations, Backups, Rollback & Scaling

## Backups, Restore & Updates

**Rainfall Music** ships an operational CLI at [scripts/ops.mjs](../scripts/ops.mjs) supporting both external databases (`DATABASE_URL`, e.g., Supabase) and bundled Compose PostgreSQL (`--profile local-db`):

- **Backup** (writes PostgreSQL custom dump `library.dump` + `/media` spool tarball `media.tar` with `0700`/`0600` permissions inside `backups/<timestamp>/`, excluded from Git & Docker build context):
  ```bash
  node scripts/ops.mjs backup
  ```
- **Restore** (stops `bot`, verifies dump, restores `/media`, runs `migrate`, restarts `bot`):
  ```bash
  node scripts/ops.mjs restore backups/<timestamp> --confirm-replace
  ```
- **Update** (creates backup, pulls `redis` & `lavalink`, rebuilds `bot`, runs Prisma migrations, recreates `bot`):
  ```bash
  node scripts/ops.mjs update
  ```
- **Manual VPS Production Deployment Update**:
  ```bash
  cd /root/Rainfall-Music
  git fetch origin main && git reset --hard origin/main
  chmod 600 .env
  docker compose build bot
  docker compose run --rm -T migrate
  docker compose up -d --force-recreate bot
  ```

## Safe Rollback Procedure

1. **Keep backup archive & `.env.bak`** in a `0700` directory outside `/root/Rainfall-Music` (for example `/root/backups/rainfall-music-<timestamp>/`).
2. **Compatibility note**: Additive Prisma migrations (`Deployment`, `Interest`) are backwards-compatible with earlier reads, whereas application rollback does **not** automatically drop columns or tables. Never run destructive `prisma migrate reset` on production data.
3. **Rollback steps** (stops only `sonata` Compose containers; preserves `Pokenaam` and unrelated host services):
   - Use the generated `rollback.sh` in your backup folder, OR manually stop `docker compose down --remove-orphans`, restore the backed-up repo tarball + `.env.bak` (`chmod 600`), rebuild, and verify `/readyz` or fallback PM2 service health (`pm2 status` confirming `Pokenaam` remains uninterrupted).

## Database Migrations

```bash
pnpm generate               # Regenerate Prisma Client
pnpm exec prisma validate   # Validate prisma/schema.prisma
pnpm migrate                # Production deploy (prisma migrate deploy)
```

## Observability (Prometheus & Grafana)

Telemetry HTTP server (`packages/core/monitor.ts`) binds to `127.0.0.1:9091` on the host (`0.0.0.0:9091` inside container forwarded to `127.0.0.1:9091`):

- `GET /healthz` — Liveness probe (`200 alive`).
- `GET /readyz` — Readiness probe (`200 ready` only when Discord gateway, Redis, PostgreSQL `SELECT 1`, and >= 1 Lavalink node are ready; otherwise `503 unavailable`).
- `GET /metrics` — Prometheus exposition format (`sonata_guilds`, `sonata_players`, `sonata_nodes`, `sonata_voice`, `sonata_queued_tracks`, `sonata_operation_seconds`, `sonata_commands_total`, `sonata_cache_events_total`, `sonata_reconnects_total`, `sonata_failures_total`, plus Node.js process/event-loop metrics).

## Horizontal Scaling & Sharding

- Each worker sets `SHARD_ID` (`0..N-1`) and `SHARD_COUNT` (`N`).
- `ShardOwnership` ([packages/core/ownership.ts](../packages/core/ownership.ts)) acquires PostgreSQL session advisory lock `owner:<appId>:<shardId>` via `pg_try_advisory_lock` and verifies `Deployment.shardCount` matches across workers.
- Guild routing formula: `(BigInt(guildId) >> 22n) % BigInt(shardCount) === shardId`.
