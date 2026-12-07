# Sonata — Production Discord Music Platform

Sonata is a self-hostable, TypeScript-strict Discord music bot and web desk engineered for low internal latency, persistent voice-channel control panels, multi-node Lavalink v4 audio routing, PostgreSQL persistence, Redis coordination, and Prometheus/Grafana observability.

---

## Key Capabilities

- **Voice Channel Control Panel (Components V2)**: Automatically creates, updates, pins (optional), restores across restarts, and recovers deleted panels directly inside the active voice channel's text chat — with fallback channel privacy protection, Discord timestamps (`<t:...:R>`), and revision-checked interactions.
- **Modular Playback Engine**: Gapless queue transitions, smooth boundary fade transitions (`/crossfade`), `/fade`, `/seek`, `/forward`, `/rewind`, `/previous`, `/restart`, `/volume`, `/mute`, and stuck-track detection.
- **Audio Effects & Equalizer**: 15-band custom `/equalizer` + 10 presets (`flat`, `bass`, `treble`, `pop`, `rock`, `jazz`, `electronic`, `classical`, `vocal`, `soft`), `bassboost`, `treble`, `nightcore`, `vaporwave`, `8d`, `karaoke`, `tremolo`, `vibrato`, `rotation`, `distortion`, `lowpass`, `highpass`, `mono`, headroom `normalize`, `pitch`, `speed`, and `rate`.
- **Queue & Personal Library**: Per-guild advisory-locked queue mutations (`add`, `playnext`, `remove`, `move`, `swap`, `jump`, `sort`, `reverse`, `shuffle`, `deduplicate`, `undo`, `save`, `load`, `import`, `export`, `fairqueue`, `voteskip`), personal favorites (tracks/artists/albums), public/private playlists, listening statistics, and GDPR-style privacy controls (`/privacy export`, `/privacy delete`, `/privacy optout`).
- **Multi-Source Resolution**: SoundCloud, Bandcamp, Twitch audio streams, direct HTTPS audio (`MP3`, `WAV`, `FLAC`, `OGG`, `AAC`, `M4A`) and Discord audio attachments via an SSRF-pinned `MediaStore`, `.m3u`/`.pls` playlists, YouTube/YouTube Music (when enabled on your Lavalink node), and metadata-only lookup (ISRC, Spotify, Apple Music, Deezer) via MusicBrainz / public APIs mapped to playable sources.
- **Multi-Node Lavalink v4.2+**: Health checks, CPU/memory/player/region-aware node scoring, per-node circuit breakers, exponential backoff with jitter, graceful node draining (`/dev drain`), and automatic player recovery across nodes.
- **Responsive Web Dashboard**: React + Vite frontend with Discord OAuth2 (PKCE + CSRF + `__Host-` cookies), Server-Sent Events (SSE) live sync, drag-and-drop queue management, filter controls, server settings, DJ permissions, library/playlists, and dark/light themes. The bot operates independently when `DASHBOARD_ENABLED=false`.
- **9 Languages**: English (`en`), Hindi (`hi`), Spanish (`es`), French (`fr`), German (`de`), Portuguese (`pt`), Japanese (`ja`), Korean (`ko`), and Arabic (`ar`).

---

## Quick Start (Docker Compose — Recommended)

You can deploy the entire stack (PostgreSQL 18, Redis 8, Lavalink 4.2.2, and Sonata) without inspecting source code.

### 1. Create a Discord Application

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**.
2. Go to **Bot**:
   - Copy the **Bot Token** (`DISCORD_TOKEN`).
   - Enable **Server Members Intent** only if needed (not required by default). Enable **Message Content Intent** **only** if you plan to configure `PREFIX` for text prefix commands.
3. Go to **General Information** and copy the **Application ID** (`DISCORD_APPLICATION_ID`).
4. (Optional, for Web Dashboard) Go to **OAuth2**:
   - Copy the **Client Secret** (`DISCORD_CLIENT_SECRET`).
   - Add Redirect URI: `https://your-domain.example/auth/callback` (or `http://localhost:8080/auth/callback` for local development).

### 2. Required Bot Permissions & Intents

- **Gateway Intents**: `Guilds`, `GuildVoiceStates`, `GuildMessages` (plus `MessageContent` only if `PREFIX` is set).
- **Recommended Guild Permissions** (`permissions=36718592`):
  - `View Channel`
  - `Connect`
  - `Speak`
  - `Send Messages`
  - `Read Message History`
  - `Embed Links`
  - `Attach Files`
  - Optional: `Manage Messages` (only if enabling panel pinning) and `Move Members` (to join full channels).
  - _Never grant `Administrator` unless required by your server policy._

### 3. Configure Environment

```bash
git clone <your-repo-url> discord-music-bot
cd discord-music-bot
node scripts/init-env.mjs
```

`init-env.mjs` generates cryptographically random secrets (`POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `LAVALINK_PASSWORD`, `SESSION_SECRET`, `GRAFANA_ADMIN_PASSWORD`) into `.env` (`chmod 600`).

Open `.env` and fill in:

```env
DISCORD_TOKEN=your-bot-token
DISCORD_APPLICATION_ID=your-application-id
OWNER_IDS=your-discord-user-id
```

Validate your `.env` before starting:

```bash
pnpm install --frozen-lockfile
pnpm preflight
```

### 4. Register Slash Commands and Start Services

```bash
# Build & register slash commands globally (or set DEV_GUILD_ID for instant guild registration)
pnpm generate
pnpm build
pnpm register

# Start PostgreSQL, Redis, Lavalink, migrations, and Sonata
docker compose up -d
```

To also start the **HTTPS Web Dashboard** (with Caddy TLS proxy) and **Prometheus + Grafana**:

```bash
# Set DASHBOARD_ENABLED=true, DASHBOARD_URL=https://music.example.org, DISCORD_CLIENT_SECRET=..., DOMAIN=music.example.org in .env
docker compose --profile web --profile monitoring up -d
```

Check container status and health:

```bash
docker compose ps
docker compose logs -f bot
```

---

## Native / Local Development Startup

```bash
# 1. Start PostgreSQL, Redis, and Lavalink locally via Docker Compose override
docker compose -f docker-compose.yml -f infrastructure/native-services.yml up -d postgres redis lavalink

# 2. Update .env LAVALINK_NODES host from lavalink:2333 to 127.0.0.1:2333
# 3. Generate Prisma client, deploy migrations, register commands, and run
pnpm generate
pnpm migrate
pnpm build
pnpm register
pnpm dev
```

---

## Documentation Index

| Document                                                 | Description                                                             |
| -------------------------------------------------------- | ----------------------------------------------------------------------- |
| [Architecture](docs/architecture.md)                     | System design, Mermaid diagrams, concurrency & latency architecture     |
| [Commands Reference](docs/commands.md)                   | Complete slash and prefix command reference                             |
| [Voice Control Panel](docs/control-panel.md)             | Components V2 panel layout, persistence, fallback & rate-limit behavior |
| [Configuration](docs/configuration.md)                   | Complete `.env` reference and `/setup` server customization             |
| [Sources & Lavalink](docs/sources-and-lavalink.md)       | Audio providers, metadata resolution, SSRF guard, multi-node Lavalink   |
| [Permissions & DJ RBAC](docs/permissions.md)             | Role hierarchy, permission keys, vote skip, audit logs                  |
| [Deployment Guide](docs/deployment.md)                   | Docker, Ubuntu VPS, Windows, Caddy/Nginx HTTPS, VPS hardware sizing     |
| [Operations & Scaling](docs/operations.md)               | Backup, restore, updates, sharding, Prometheus & Grafana                |
| [Performance Benchmarks](docs/performance-benchmarks.md) | Measured latency methodology and p50/p95/p99 reports                    |
| [Security Audit](docs/security-audit.md)                 | Security verification, SSRF/CSRF/OAuth2 controls, dependency audit      |
| [Feature Completion Matrix](docs/feature-matrix.md)      | Complete feature matrix, verification status & known limitations        |
| [Troubleshooting](docs/troubleshooting.md)               | Diagnosing Discord, Lavalink, database, Redis, and dashboard issues     |
