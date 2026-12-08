# Architecture

**Rainfall Music** uses a strict layered monorepo separating pure deterministic state transitions, audio transport & provider integration, persistent business coordination, Discord I/O, and the web dashboard.

## System Topology

```mermaid
flowchart LR
  User["Discord Listener / Browser"] -->|Slash, Panel, Prefix| Bot["apps/bot (Gateway, Panels, Interactions)"]
  User -->|HTTPS / SSE| API["apps/api + apps/dashboard (OAuth2, REST, React)"]
  Bot --> Core["packages/core (MusicPlatform, Store, Transient, Access)"]
  API --> Core
  Core -->|Advisory Locks & Transactions| PG["PostgreSQL / Supabase (Prisma ORM)"]
  Core -->|Cooldowns, Votes, Sessions, Cache| Redis["Private Redis 8"]
  Core --> Engine["packages/engine (State, Filters, AudioGateway, Resolver, Spotify, MediaStore)"]
  Engine -->|Private Bridge WebSocket + REST| LL["Self-Hosted Lavalink v4.2.2 + YouTube + LavaSrc"]
  Engine -->|SSRF-Pinned HTTPS Spool| Media["/media Volume"]
  Core -->|Metrics /healthz /readyz| Prom["Prometheus + Grafana (Private / Loopback)"]
```

## Module Responsibilities

| Path                           | Role                                                                                                                                                                       |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/engine/state.ts`     | Pure, immutable `PlayerState` reducer (`transition`), `position`, `queueDuration`, `recommend`, `identity`.                                                                |
| `packages/engine/filters.ts`   | Safe Lavalink `FilterOptions` compilation, 10 built-in `EQ_PRESETS`, headroom normalization (`normalize`), clipping bounds.                                                |
| `packages/engine/spotify.ts`   | Official Spotify Web API client (`Client Credentials`, PKCE OAuth helpers, `429 Retry-After` backoff, paginated albums, artist fallback, `spotify.link` SSRF expansion).   |
| `packages/engine/media.ts`     | SSRF-hardened `MediaStore`, DNS pinning (`publicAddress`), container magic validation, `.m3u`/`.pls` parsing.                                                              |
| `packages/engine/catalog.ts`   | Metadata resolution (`MusicBrainz`, Deezer public API, iTunes Lookup, Spotify oEmbed fallback) + `matchCredit`.                                                            |
| `packages/engine/providers.ts` | `Resolver` with progressive track-1 playback, bounded concurrency (`<= 4`), request deduplication, 128-entry LRU cache (`600s` TTL), `BoundedRest` (4 MiB payload cap).    |
| `packages/engine/gateway.ts`   | `AudioGateway` wrapping `Shoukaku`: multi-node ranking (`-25 * priority`), circuit breakers, exponential backoff, draining, failover, voice sync.                          |
| `packages/core/platform.ts`    | `MusicPlatform`: per-guild serial lanes, PostgreSQL advisory transactions, progressive import supervision, idempotency receipts, crossfade/fade timers, autoplay prefetch. |
| `packages/core/access.ts`      | Role-based authorization (`authorize`), DJ-only mode, role overrides, restricted channels, VC visibility checks.                                                           |
| `packages/core/library.ts`     | Personal library, favorites (`Favorite` & `Interest`), playlists, listening history, aggregations, privacy export/delete.                                                  |
| `packages/core/lyrics.ts`      | Attributed synced lyrics resolution with Redis caching (`3600s` TTL).                                                                                                      |
| `packages/core/store.ts`       | Prisma ORM wrapper (`Store`), transaction advisory locks (`pg_advisory_xact_lock`), retention cleanup.                                                                     |
| `packages/core/transient.ts`   | Redis wrapper (`Transient`), atomic Lua vote counting, per-user cooldowns, PKCE/session/token/lyrics KV.                                                                   |
| `packages/core/ownership.ts`   | `ShardOwnership` using PostgreSQL session advisory lock (`pg_try_advisory_lock`) and `Deployment` table validation.                                                        |
| `packages/core/monitor.ts`     | Prometheus `/metrics`, `/healthz`, `/readyz` HTTP telemetry server.                                                                                                        |
| `apps/bot/`                    | Discord.js client, slash commands (`commands.ts`), Components V2 panel (`panel.ts`), SHA-256 edit-deduped lifecycle (`panels.ts`), interactions (`interactions.ts`).       |
| `apps/api/`                    | Node HTTP server (`server.ts`) with OAuth2 PKCE, HMAC-signed cookies, CSRF, rate budgets, SSE invalidation, and `dashboardPort` (`adapter.ts`).                            |
| `apps/dashboard/`              | React 19 + Vite single-page desk with dark/light themes and responsive mobile layout.                                                                                      |

## Concurrency & Consistency Model

1. **Immediate Interaction Acknowledgement**: `interactions.ts` opens modals synchronously or calls `deferReply({ flags: MessageFlags.Ephemeral })` immediately before external searches or database transactions.
2. **In-Memory Guild Serial Lanes**: `MusicPlatform.serial(guildId, fn)` serializes mutations per guild (global pending cap `256`) so concurrent button presses execute deterministically.
3. **Database Advisory Locks & Revision Checks**: `Store.transaction` acquires `pg_advisory_xact_lock(hashtextextended('guild:' + guildId, 0))` (and user lock on library mutations) and checks `Receipt` idempotency plus optional `expectedRevision`.
4. **Progressive Import Generation Safety**: Active background catalog imports hold a per-guild `AbortController` and generation token, automatically aborted on `stop`, `clear`, `leave`, guild removal, or shutdown.
5. **Desired-State Recovery**: PostgreSQL persists `PlayerSession` before `AudioGateway.sync` updates Lavalink. If Lavalink disconnects temporarily, `MusicPlatform` flags the guild `dirty` and reconciles every 10 seconds and once both Discord gateway and Lavalink are ready.

## Database Schema Overview

Defined in [prisma/schema.prisma](../prisma/schema.prisma) with additive SQL migrations in `prisma/migrations/`:

- `Deployment`: Enforces consistent `shardCount` per `appId`.
- `Guild`, `GuildSettings`, `PlayerSession`, `ControlPanel`, `AuditLog`: Per-server state, JSON settings, revisioned session snapshots, active panel reference, and audit logs.
- `User`, `Track`, `Favorite`, `Interest`, `Playlist`, `PlaylistTrack`, `Listen`: Normalized personal library, content-addressed track metadata, ordered playlist entries, and time-indexed listening history.
- `Receipt`: Idempotency deduplication table pruned after 24 hours.
