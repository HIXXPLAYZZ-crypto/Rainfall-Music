# Deployment Guide

## VPS Hardware Sizing Recommendations

The containerized stack runs **Rainfall Music (Node.js 26)**, **Self-Hosted Lavalink v4.2.2 (JVM + youtube-plugin 1.18.2 + LavaSrc 4.8.3)**, **Private Redis 8**, and **Existing Supabase PostgreSQL** (or bundled **PostgreSQL 18** via `--profile local-db`) — plus optional **Caddy TLS Proxy**, **Prometheus**, and **Grafana**:

| Server Profile             | Suitability                       | Notes & Capacity Guidance                                                                                                                                |
| -------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1 vCPU / 1 GB RAM**      | **INSUFFICIENT** for full stack   | JVM Lavalink + Redis + Node.js risk OOM/swap thrashing. Use at least 2 GB RAM (or offload Lavalink).                                                     |
| **2 vCPU / 2 GB RAM**      | **Minimum**                       | Fits small private bots (`--max-old-space-size`, `-Xmx512m`) without the `monitoring` profile.                                                           |
| **2 vCPU / 4 GB RAM**      | **Recommended Single-VPS**        | Comfortably runs bot, self-hosted Lavalink, private Redis, dashboard, and backups.                                                                       |
| **4 vCPU+ / 8 GB+ RAM**    | **Production Headroom**           | High capacity for concurrent guild audio pipelines, JVM headroom (`-Xmx768m`), and observability.                                                        |
| **Distributed Multi-Node** | **Large Multi-Shard Deployments** | Dedicated external PostgreSQL + Redis, multiple shard workers (`SHARD_ID`/`SHARD_COUNT`), and multi-region Lavalink v4.2+ nodes over private networking. |

> Observed VPS production footprint on Ubuntu 22.04 (`12 vCPU / 47 GiB RAM`) for idle/active monitoring: `bot` `~117 MiB` (limit `768 MiB`), `lavalink` `~241 MiB` (limit `1 GiB`), `redis` `~5.6 MiB` (limit `256 MiB`, `192M` cap).

## Docker Compose Deployment (Production VPS)

1. **Prepare hardened environment (`.env`, `chmod 600`)**:

   ```bash
   node scripts/init-env.mjs --single
   chmod 600 .env
   ```

   Configure `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`, `OWNER_IDS`, `DATABASE_URL` (external Supabase session pooler or `postgresql://sonata:<POSTGRES_PASSWORD>@postgres:5432/sonata` with `--profile local-db`), `REDIS_PASSWORD`, `LAVALINK_PASSWORD`, `LAVALINK_NODES`, `ALLOW_LAVALINK_HTTP=false`, `SEARCH_SOURCES=ytmusic,youtube,spotify`, and optional `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET`.

2. **Build, migrate & start core stack**:

   ```bash
   docker compose build bot
   docker compose up -d media-init redis lavalink
   docker compose run --rm -T migrate
   docker compose up -d bot
   ```

   If deploying bundled PostgreSQL instead of external Supabase/PostgreSQL:

   ```bash
   docker compose --profile local-db up -d
   ```

3. **Register Slash Commands**:

   ```bash
   docker compose exec -T bot node --env-file-if-exists=.env dist/apps/register.js
   ```

4. **Enable Optional Web Dashboard & Monitoring**:
   Ensure `DASHBOARD_ENABLED=true`, `DASHBOARD_URL=https://music.example.org`, `DISCORD_CLIENT_SECRET`, `SESSION_SECRET` (`32+` chars), and `DOMAIN` are set in `.env` (override `WEB_HTTP_PORT`/`WEB_HTTPS_PORT` if host Nginx already uses `80`/`443`):

   ```bash
   docker compose --profile web --profile monitoring up -d
   ```

5. **Nginx Reverse Proxy Option**:
   A production Nginx template with TLS and SSE `proxy_buffering off` is included at [infrastructure/nginx/sonata.conf](../infrastructure/nginx/sonata.conf).

## Local Development

```bash
# Start Redis, Lavalink, and local PostgreSQL cleanly on loopback ports:
docker compose --profile local-db -f docker-compose.yml -f infrastructure/native-services.yml up -d postgres redis lavalink
pnpm generate
pnpm migrate
pnpm dev
```

## Security & Network Isolation

- `docker-compose.yml` isolates `redis` strictly on `private` (`internal: true`) with zero host ports exposed; `lavalink` sits on `private` + `egress` with **no** host ports exposed.
- Only `bot` metrics/health binds locally to `127.0.0.1:9091:9091` (never `0.0.0.0`); `proxy` ports are only exposed under `--profile web`.
- All three core containers drop root (`bot`: uid `1000 node`, `lavalink`: uid `322 lavalink`, `redis`: PID 1 `redis`) with `no-new-privileges:true`, bounded CPU/RAM limits, and JSON log rotation (`10m` x `3`).
