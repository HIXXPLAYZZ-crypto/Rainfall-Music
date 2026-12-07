# Architecture

Sonata uses a strict layered monorepo separating pure deterministic state transitions, audio transport, persistent business coordination, Discord I/O, and the web dashboard.

## System Topology

```mermaid
flowchart LR
  User["Discord Listener / Browser"] -->|Slash, Panel, Prefix| Bot["apps/bot (Gateway, Panels, Interactions)"]
  User -->|HTTPS / SSE| API["apps/api + apps/dashboard (OAuth2, REST, React)"]
  Bot --> Core["packages/core (MusicPlatform, Store, Transient, Access)"]
  API --> Core
  Core -->|Advisory Locks & Transactions| PG["PostgreSQL 18 (Prisma ORM)"]
  Core -->|Cooldowns, Votes, Sessions, Cache| Redis["Redis 8"]
  Core --> Engine["packages/engine (State, Filters, AudioGateway, Resolver, MediaStore)"]
  Engine -->|WebSocket + Bounded REST| LL["Lavalink v4.2+ Cluster"]
  Engine -->|SSRF-Pinned HTTPS Spool| Media["/media Volume"]
  Core -->|Metrics /healthz /readyz| Prom["Prometheus + Grafana"]
```

## Module Responsibilities

| Path                           | Role                                                                                                                                                                                                     |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/engine/state.ts`     | Pure, immutable `PlayerState` reducer (`transition`), `position`, `queueDuration`, `recommend`, `identity`.                                                                                              |
| `packages/engine/filters.ts`   | Safe Lavalink `FilterOptions` compilation, 10 built-in `EQ_PRESETS`, headroom normalization (`normalize`), clipping bounds.                                                                              |
| `packages/engine/media.ts`     | SSRF-hardened `MediaStore`, DNS pinning (`publicAddress`), container magic validation, `.m3u`/`.pls` parsing.                                                                                            |
| `packages/engine/catalog.ts`   | Metadata-only lookup (`MusicBrainz`, Deezer public API, iTunes Lookup, Spotify oEmbed) + `matchCredit`.                                                                                                  |
| `packages/engine/providers.ts` | `Resolver` with request deduplication, 128-entry LRU cache, `BoundedRest` (4 MiB payload cap), route normalization.                                                                                      |
| `packages/engine/gateway.ts`   | `AudioGateway` wrapping `Shoukaku`: multi-node ranking, circuit breakers, exponential backoff, draining, failover, voice sync.                                                                           |
| `packages/core/platform.ts`    | `MusicPlatform`: per-guild serial lanes, PostgreSQL advisory transactions, idempotency receipts, crossfade/fade timers, autoplay prefetch.                                                               |
| `packages/core/access.ts`      | Role-based authorization (`authorize`), DJ-only mode, role overrides, channel restrictions, VC visibility checks.                                                                                        |
| `packages/core/library.ts`     | Personal library, favorites (`Favorite` & `Interest`), playlists, listening history, aggregations, privacy export/delete.                                                                                |
| `packages/core/store.ts`       | Prisma ORM wrapper (`Store`), transaction advisory locks (`pg_advisory_xact_lock`), retention cleanup.                                                                                                   |
| `packages/core/transient.ts`   | Redis wrapper (`Transient`), atomic Lua vote counting, per-user cooldowns, PKCE/session KV.                                                                                                              |
| `packages/core/ownership.ts`   | `ShardOwnership` using PostgreSQL session advisory lock (`pg_try_advisory_lock`) and `Deployment` table validation.                                                                                      |
| `packages/core/monitor.ts`     | Prometheus `/metrics`, `/healthz`, `/readyz` HTTP server.                                                                                                                                                |
| `apps/bot/`                    | Discord.js client, slash command definitions (`commands.ts`), Components V2 panel renderer (`panel.ts`), lifecycle manager (`panels.ts`), interactions (`interactions.ts`), gateway wiring (`index.ts`). |
| `apps/api/`                    | Node HTTP server (`server.ts`) with OAuth2 PKCE, HMAC-signed cookies, CSRF, rate budgets, SSE invalidation, and `dashboardPort` (`adapter.ts`).                                                          |
| `apps/dashboard/`              | React 19 + Vite single-page desk with dark/light themes and responsive mobile layout.                                                                                                                    |

## Concurrency & Consistency Model

1. **Immediate Interaction Acknowledgement**: `interactions.ts` opens modals synchronously for modal actions or calls `deferReply({ flags: MessageFlags.Ephemeral })` immediately before external searches or database transactions.
2. **In-Memory Guild Serial Lanes**: `MusicPlatform.serial(guildId, fn)` serializes mutations per guild (with a global pending cap of `256`) so concurrent button presses execute sequentially in deterministic order.
3. **Database Advisory Locks & Revision Checks**: `Store.transaction` acquires `pg_advisory_xact_lock(hashtextextended('guild:' + guildId, 0))` (and user lock when mutating libraries) and verifies `Receipt` idempotency keys plus optional `expectedRevision` to reject stale panel/dashboard clicks.
4. **Desired-State Recovery**: PostgreSQL persists `PlayerSession` before `AudioGateway.sync` updates Lavalink. If Lavalink is temporarily unreachable, `MusicPlatform` flags the guild `dirty` and reconciles it automatically every 10 seconds or upon `AudioGateway.ready`.

## Database Schema Overview

Defined in [prisma/schema.prisma](../prisma/schema.prisma) with SQL migrations in `prisma/migrations/`:

- `Deployment`: Enforces consistent `shardCount` per `appId`.
- `Guild`, `GuildSettings`, `PlayerSession`, `ControlPanel`, `AuditLog`: Per-server state, JSON settings, revisioned session snapshots, active panel message reference, and audit logs.
- `User`, `Track`, `Favorite`, `Interest`, `Playlist`, `PlaylistTrack`, `Listen`: Normalized personal library, content-addressed track cache, ordered playlist entries, and time-indexed listening history.
- `Receipt`: Idempotency deduplication table pruned after 24 hours.
