# Rainfall Music — Production Discord Music Platform

**Rainfall Music** (`Rainfall-Music`) is a production-grade, TypeScript-strict Discord music platform built for low-latency playback, persistent interactive voice-channel control panels, progressive playlist resolution, self-hosted Lavalink v4 audio routing, Supabase/PostgreSQL persistence, private Redis caching, and optional web dashboard + Prometheus/Grafana observability.

---

## Key Capabilities

- **Voice Channel Control Panel (Components V2)**: Automatically creates, updates (with SHA-256 identical-edit skipping), pins (optional via `PinMessages`), restores across restarts, moves across voice channels, and recovers deleted panels directly inside the active voice channel's built-in text chat — with fallback channel privacy protection, Discord timestamps (`<t:...:R>`), `UP NEXT` 5-track queue previews, progressive import progress, and revision-checked interactions.
- **Modular Playback Engine**: Queue transitions, smooth boundary fade transitions (`/crossfade`), `/fade`, `/seek`, `/forward`, `/rewind`, `/previous`, `/restart`, `/volume`, `/mute`, `/autoplay`, 24/7 mode, and dual-node failover + stuck-track recovery.
- **Audio Effects & Equalizer**: 15-band custom `/equalizer` + 10 presets (`flat`, `bass`, `treble`, `pop`, `rock`, `jazz`, `electronic`, `classical`, `vocal`, `soft`), `bassboost`, `treble`, `nightcore`, `vaporwave`, `8d`, `karaoke`, `tremolo`, `vibrato`, `rotation`, `distortion`, `lowpass`, `highpass`, `mono`, headroom `normalize`, `pitch`, `speed`, and `rate`.
- **Queue & Personal Library**: Per-guild advisory-locked queue mutations (`add`, `playnext`, `remove`, `move`, `swap`, `jump`, `sort`, `reverse`, `shuffle`, `deduplicate`, `undo`, `save`, `load`, `import`, `export`, `fairqueue`, `voteskip`), interactive paginated queue/favorites/history/lyrics views, personal playlists, listening statistics, and privacy controls (`/privacy export`, `/privacy delete`, `/privacy optout`).
- **Multi-Source Resolution & Native Spotify API**: YouTube & YouTube Music (`youtube-plugin:1.18.2`), LavaSrc `4.8.3` + native TypeScript **Spotify Web API** client (Client Credentials token caching, optional Authorization Code + PKCE, `429 Retry-After` backoff, paginated albums, artist track lookups, and SSRF-safe `spotify.link` expansion), Bandcamp, Twitch, Deezer/Apple public metadata fallbacks, ISRC lookups via MusicBrainz, direct HTTPS audio (`MP3`, `WAV`, `FLAC`, `OGG`, `AAC`, `M4A`) & Discord attachments via DNS-pinned `MediaStore`, and `.m3u`/`.pls` playlists.
- **Progressive Playlist Loading**: Starts playback immediately once the first playable track in a multi-track catalog/manifest resolves, streaming remaining tracks asynchronously with bounded concurrency (`<= 4`) and automatic cancellation on `stop`, `clear`, or `leave`.
- **Self-Hosted Multi-Node Lavalink v4.2+**: Health checks, CPU/memory/player/region-aware node scoring, isolated circuit breakers, exponential backoff with jitter, graceful node draining (`/dev drain`), generic `http` source disabled (`http: false`), and automatic player recovery.
- **Responsive Web Dashboard (Optional)**: React + Vite frontend with Discord OAuth2 (PKCE + CSRF + `__Host-` cookies), SSE live sync, drag-and-drop queue management, filter controls, server settings, DJ permissions, library/playlists, and dark/light themes. Operates headlessly when `DASHBOARD_ENABLED=false`.
- **9 Languages**: English (`en`), Hindi (`hi`), Spanish (`es`), French (`fr`), German (`de`), Portuguese (`pt`), Japanese (`ja`), Korean (`ko`), and Arabic (`ar`).

---

## Quick Start (Docker Compose — Recommended)

### 1. Create a Discord Application

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**.
2. Go to **Bot**:
   - Copy the **Bot Token** (`DISCORD_TOKEN`).
   - Enable **Message Content Intent** if using `PREFIX_MODE=true` for custom text prefixes and per-member no-prefix commands.
3. Go to **General Information** and copy the **Application ID** (`DISCORD_APPLICATION_ID`).
4. (Optional, for Web Dashboard) Go to **OAuth2**:
   - Copy the **Client Secret** (`DISCORD_CLIENT_SECRET`).
   - Add Redirect URI: `https://your-domain.example/auth/callback` (or `http://localhost:8080/auth/callback` for local development).

### 2. Required Bot Permissions & Intents

- **Gateway Intents**: `Guilds`, `GuildVoiceStates`, `GuildMessages` (plus `MessageContent` when `PREFIX_MODE=true`).
- **Recommended Guild Permissions** (`permissions=3263488`):
  - `View Channel`
  - `Connect`
  - `Speak`
  - `Read Message History`
  - `Send Messages`
  - `Embed Links`
  - `Attach Files`
  - Optional: `Pin Messages` (if enabling `/setup panel pin:true`) and `Move Members` (to join full channels).
  - _Never grant `Administrator` unless required by your server policy._

### 3. Configure Environment

```bash
git clone https://github.com/HIXXPLAYZZ-crypto/Rainfall-Music.git rainfall-music
cd rainfall-music
node scripts/init-env.mjs
```

`init-env.mjs` generates cryptographically random secrets (`POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `LAVALINK_PASSWORD`, `SESSION_SECRET`, `GRAFANA_ADMIN_PASSWORD`) into `.env` (`chmod 600`).

Open `.env` and configure:

- Required: `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`, `OWNER_IDS`, `DATABASE_URL` (use `@postgres:5432/sonata` if using Compose `--profile local-db`, or your Supabase/PostgreSQL connection string for external DBs).
- Optional Spotify integration: `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `SPOTIFY_COUNTRY` (and `SPOTIFY_REDIRECT_URI` if enabling user OAuth).

### 4. Register Slash Commands, Migrate & Start Services

```bash
pnpm install --frozen-lockfile
pnpm generate
pnpm build
pnpm register

# External DB (e.g. Supabase) + dedicated private Redis + self-hosted Lavalink + Bot:
docker compose up -d

# Or include bundled local PostgreSQL 18 container:
# docker compose --profile local-db up -d
```

To also start the **HTTPS Web Dashboard** (Caddy) and **Prometheus + Grafana**:

```bash
docker compose --profile web --profile monitoring up -d
```

Verify container health and readiness:

```bash
docker compose ps
docker compose logs -f bot lavalink
curl -fsS http://127.0.0.1:9091/readyz
```

---

## Native / Local Development Startup

```bash
# Set MEDIA_DIR in .env (e.g., ./work/media), then start backing services locally:
docker compose --profile local-db -f docker-compose.yml -f infrastructure/native-services.yml up -d postgres redis lavalink

# Update DATABASE_URL, REDIS_URL, and LAVALINK_NODES in .env to 127.0.0.1
pnpm generate
pnpm migrate
pnpm preflight
pnpm build
pnpm register
pnpm dev
```

---

## Documentation Index

| Document                                                 | Description                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------------- |
| [Architecture](docs/architecture.md)                     | System design, Mermaid diagrams, concurrency & latency architecture       |
| [Commands Reference](docs/commands.md)                   | Complete slash (60 root + 7 groups, 131 paths) and prefix reference       |
| [Voice Control Panel](docs/control-panel.md)             | Components V2 panel layout, persistence, fallback & rate-limit behavior   |
| [Configuration](docs/configuration.md)                   | Complete `.env`, Spotify Developer setup & `/setup` customization         |
| [Sources & Lavalink](docs/sources-and-lavalink.md)       | Audio providers, Spotify API policy limits, SSRF guard & Lavalink v4.2+   |
| [Permissions & DJ RBAC](docs/permissions.md)             | Role hierarchy, permission keys, vote skip, no-prefix & channel guards    |
| [Deployment Guide](docs/deployment.md)                   | Docker Compose, Ubuntu VPS cutover, Nginx/Caddy TLS & sizing guide        |
| [Operations & Scaling](docs/operations.md)               | Backup, restore, updates, rollback procedures, sharding & Prometheus      |
| [Performance Benchmarks](docs/performance-benchmarks.md) | Measured in-memory + live VPS latency methodology & benchmarks            |
| [Security Audit](docs/security-audit.md)                 | SSRF/CSRF/OAuth2 controls, log/error redaction & dependency scan          |
| [Feature Completion Matrix](docs/feature-matrix.md)      | Complete feature status matrix & documented technical boundaries          |
| [Troubleshooting](docs/troubleshooting.md)               | Diagnosing Discord, Lavalink, Spotify, database, Redis & dashboard issues |
