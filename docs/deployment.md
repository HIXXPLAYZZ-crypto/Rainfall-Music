# Deployment Guide

## VPS Hardware Sizing Recommendations

The complete Docker Compose stack runs **PostgreSQL 18**, **Redis 8**, **Lavalink v4.2.2 (JVM)**, and **Sonata (Node.js 26)** — plus optional **Caddy**, **Prometheus**, and **Grafana**.

| Server Profile             | Suitability                               | Notes & Capacity Guidance                                                                                                                                       |
| -------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1 vCPU / 1 GB RAM**      | **INSUFFICIENT** for full stack           | JVM Lavalink (`-Xmx512m`) + PostgreSQL + Redis + Node.js will trigger OOM kills or severe swap thrashing. Use at least 2 GB RAM (or offload DB/Lavalink).       |
| **2 vCPU / 2 GB RAM**      | **Minimum** (bot + DB + Redis + Lavalink) | Suitable for small private deployments (do not enable `monitoring` profile on 2 GB RAM without 2 GB swap).                                                      |
| **2 vCPU / 4 GB RAM**      | **Recommended Single-VPS**                | Comfortably runs bot, dashboard, Caddy TLS, PostgreSQL, Redis, Lavalink, and monitoring.                                                                        |
| **4 vCPU / 8 GB RAM**      | **Medium / Public Production**            | Dedicated headroom for audio encoding/filters across many concurrent voice players, dashboard traffic, and backups.                                             |
| **Distributed Multi-Node** | **Large Public Deployments**              | Separate PostgreSQL + Redis host, multiple shard workers (`SHARD_ID`/`SHARD_COUNT`), and regional Lavalink v4.2+ nodes behind private VPC/WireGuard networking. |

> Note: Actual simultaneous voice player capacity depends heavily on active audio filters (timescale/EQ resampling on Lavalink) and source bandwidth; measure with `sonata_players`, JVM heap, and CPU load in Grafana rather than relying on arbitrary guild counts.

## Docker Compose Deployment (Linux / Ubuntu VPS / Windows Docker Desktop)

1. **Generate secrets and `.env`**:

   ```bash
   node scripts/init-env.mjs
   ```

   Edit `.env` and populate `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`, and `OWNER_IDS`.

2. **Build, register commands, and start**:

   ```bash
   pnpm install --frozen-lockfile
   pnpm generate
   pnpm build
   pnpm register
   docker compose up -d
   ```

3. **Enable Web Dashboard (Caddy HTTPS) and Monitoring**:
   Update `.env`:

   ```env
   DASHBOARD_ENABLED=true
   DASHBOARD_URL=https://music.example.org
   DISCORD_CLIENT_SECRET=your-oauth-secret
   DOMAIN=music.example.org
   ```

   Ensure DNS `A`/`AAAA` records point to your server and ports `80` and `443` are open, then run:

   ```bash
   docker compose --profile web --profile monitoring up -d
   ```

4. **Using Nginx instead of Caddy**:
   A production Nginx reverse proxy template with TLS and SSE `proxy_buffering off` is provided at [infrastructure/nginx/sonata.conf](../infrastructure/nginx/sonata.conf).

## Native Ubuntu / Linux Server Deployment (systemd)

1. Install Node.js 26 LTS, `pnpm@12.26.0`, PostgreSQL 18, Redis 8, Java 17+ (for Lavalink v4.2.2), and build Sonata:
   ```bash
   pnpm install --frozen-lockfile
   pnpm generate
   pnpm build
   pnpm migrate
   pnpm register
   ```
2. Update `LAVALINK_NODES` in `.env` from `lavalink:2333` to `127.0.0.1:2333` and set `MEDIA_DIR=/opt/sonata/media`.
3. Validate configuration:
   ```bash
   pnpm preflight
   ```
4. Install the systemd service from [infrastructure/systemd/sonata.service](../infrastructure/systemd/sonata.service):
   ```bash
   sudo cp infrastructure/systemd/sonata.service /etc/systemd/system/sonata.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now sonata
   ```

## Local Development (Windows / macOS / Linux)

Run only backing services in Docker while running Sonata locally with hot TypeScript execution (`tsx`):

```bash
docker compose -f docker-compose.yml -f infrastructure/native-services.yml up -d postgres redis lavalink
# Set DATABASE_URL, REDIS_URL, and LAVALINK_NODES to 127.0.0.1 in .env
pnpm generate
pnpm migrate
pnpm dev
```

## Security & Network Isolation

- `docker-compose.yml` keeps PostgreSQL (`5432`), Redis (`6379`), Lavalink (`2333`), and Prometheus (`9090`) on Docker's internal bridge network by default — only Caddy (`80`/`443`) and localhost-bound Grafana (`127.0.0.1:3000`) expose host ports.
- The bot container runs as non-root `USER node` with `no-new-privileges: true`.
