# Configuration Reference

All startup configuration is validated strictly with Zod (`packages/core/config.ts`). Invalid or missing required variables terminate startup with field names only — never printing secret values.

## Environment Variables (`.env`)

| Variable                           | Required               | Default        | Description                                                                                                                     |
| ---------------------------------- | ---------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_TOKEN`                    | Yes                    | —              | Discord bot token from Developer Portal                                                                                         |
| `DISCORD_APPLICATION_ID`           | Yes                    | —              | Discord Application / Client snowflake ID                                                                                       |
| `OWNER_IDS`                        | No                     | `""`           | Comma-separated Discord user IDs authorized for `/dev` commands                                                                 |
| `DEV_GUILD_ID`                     | No                     | —              | Optional guild ID for instant command registration during development                                                           |
| `NODE_ENV`                         | No                     | `production`   | `production`, `development`, or `test`                                                                                          |
| `DATABASE_URL`                     | Yes                    | —              | PostgreSQL connection URI (`postgresql://...`; e.g., Supabase session pooler or Compose `@postgres:5432/sonata`)                |
| `POSTGRES_PASSWORD`                | `--profile local-db`   | —              | Password for optional bundled `postgres` Compose container                                                                      |
| `REDIS_PASSWORD`                   | Compose                | —              | Password for private Compose `redis` container (`--requirepass`)                                                                |
| `REDIS_URL`                        | Multi-shard            | In-memory      | Redis URI (`redis://:...` or `rediss://:...`); Compose overrides to private `redis:6379` inside app containers                  |
| `LAVALINK_PASSWORD`                | Yes                    | —              | Primary Lavalink node password                                                                                                  |
| `LAVALINK_SECONDARY_PASSWORD`      | `--profile ha`         | —              | Optional secondary HA Lavalink node password                                                                                    |
| `LAVALINK_NODES`                   | Yes                    | —              | JSON array of Lavalink v4.2+ nodes (`lavalink:2333` in Compose)                                                                 |
| `SPOTIFY_CLIENT_ID`                | Recommended            | —              | Spotify Developer Client ID (used by both native `SpotifyClient` and Lavalink LavaSrc)                                          |
| `SPOTIFY_CLIENT_SECRET`            | Recommended            | —              | Spotify Developer Client Secret                                                                                                 |
| `SPOTIFY_REDIRECT_URI`             | Optional               | —              | HTTPS redirect URI (`https://.../auth/spotify/callback` in production) for user Spotify OAuth PKCE flows                        |
| `SPOTIFY_COUNTRY`                  | No                     | `IN`           | ISO 3166-1 alpha-2 Spotify market code (uppercase 2 letters)                                                                    |
| `DASHBOARD_ENABLED`                | No                     | `false`        | Enable HTTP dashboard server (`true` / `false`)                                                                                 |
| `DASHBOARD_URL`                    | If dashboard           | —              | Public origin (`https://...` required when `NODE_ENV=production`)                                                               |
| `DISCORD_CLIENT_SECRET`            | If dashboard           | —              | Discord OAuth2 client secret                                                                                                    |
| `SESSION_SECRET`                   | If dashboard           | —              | Random secret, minimum 32 characters                                                                                            |
| `DOMAIN`                           | `--profile web`        | `localhost`    | Domain configured on Caddy TLS reverse proxy                                                                                    |
| `WEB_HTTP_PORT` / `WEB_HTTPS_PORT` | `--profile web`        | `80` / `443`   | Host ports published by optional Caddy container (override when host Nginx already occupies port `80`)                          |
| `PORT`                             | No                     | `8080`         | Internal dashboard HTTP port                                                                                                    |
| `METRICS_HOST`                     | No                     | `127.0.0.1`    | Telemetry bind host (Compose overrides container bind to `0.0.0.0` while publishing only `127.0.0.1:9091:9091`)                 |
| `METRICS_PORT`                     | No                     | `9091`         | Telemetry port (`/healthz`, `/readyz`, `/metrics`)                                                                              |
| `GRAFANA_ADMIN_PASSWORD`           | `--profile monitoring` | —              | Admin password for optional Grafana container                                                                                   |
| `LOG_LEVEL`                        | No                     | `info`         | `debug`, `info`, `warn`, or `error`                                                                                             |
| `DEFAULT_LANGUAGE`                 | No                     | `en`           | `en`, `hi`, `es`, `fr`, `de`, `pt`, `ja`, `ko`, `ar`                                                                            |
| `DEFAULT_VOLUME`                   | No                     | `65`           | Initial guild volume (`0–100`, must not exceed `MAX_VOLUME`)                                                                    |
| `MAX_VOLUME`                       | No                     | `100`          | Maximum allowed guild volume (`1–100`)                                                                                          |
| `QUEUE_LIMIT`                      | No                     | `1000`         | Default max queue tracks per guild (`1–10000`)                                                                                  |
| `PLAYLIST_LIMIT`                   | No                     | `500`          | Default max tracks per playlist / catalog import (`1–2000`)                                                                     |
| `IDLE_SECONDS`                     | No                     | `300`          | Default idle VC disconnect timeout (`10–86400`)                                                                                 |
| `SEARCH_SOURCES`                   | No                     | `soundcloud`   | Priority list from `ytmusic`, `youtube`, `spotify`, `soundcloud`, `deezer` (recommended VPS setting: `ytmusic,youtube,spotify`) |
| `ALLOW_LAVALINK_HTTP`              | No                     | `false`        | Keep `false` on self-hosted nodes (`http: false`)                                                                               |
| `RETENTION_DAYS`                   | No                     | `90`           | Days before old `Listen` & `AuditLog` entries are pruned (`1–730`)                                                              |
| `SHARD_ID` / `SHARD_COUNT`         | No                     | `0` / `1`      | Worker shard index and total cluster shard count                                                                                |
| `PREFIX_MODE`                      | No                     | `true`         | Enable gateway `MessageContent` intent and prefix / per-member no-prefix commands                                               |
| `PREFIX`                           | No                     | `!`            | Default prefix (`1–10` non-whitespace chars; cannot start with `/` or contain `@`)                                              |
| `SUPPORT_URL`                      | No                     | —              | Optional `https://` support link returned by `/support`                                                                         |
| `MEDIA_DIR` / `NODE_MEDIA_DIR`     | No                     | `—` / `/media` | Host/container directory for SSRF-vetted direct audio spooling                                                                  |
| `MEDIA_MAX_BYTES`                  | No                     | `25165824`     | Max direct media download size (`1024`–`104857600` bytes / `100 MiB`)                                                           |
| `MUSICBRAINZ_CONTACT`              | No                     | —              | Operator contact URI/email (no whitespace/parentheses) enabling MusicBrainz & fallback catalog resolution                       |
| `LYRICS_DIRECTORY`                 | No                     | —              | Directory containing `<sha256(artist.lower + "\n" + title.lower)>.json` attributed lyrics files                                 |
| `LYRICS_ENDPOINT`                  | No                     | —              | Optional `https://` authorized lyrics JSON endpoint (cached in Redis for 3600s when found)                                      |
| `LYRICS_TOKEN`                     | No                     | —              | Optional Bearer token for `LYRICS_ENDPOINT`                                                                                     |

## Spotify Developer Portal Setup

1. Create an app in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard).
2. Copy **Client ID** (`SPOTIFY_CLIENT_ID`) and **Client Secret** (`SPOTIFY_CLIENT_SECRET`) into `.env`.
3. Under **Current Spotify API Policy**:
   - Track metadata (`/v1/tracks/{id}`), paginated album tracks (`/v1/albums/{id}/tracks`), and artist track resolution work with Client Credentials in Development Mode.
   - Playlist track endpoints (`/v1/playlists/{id}/items`) require user OAuth authorization (`SPOTIFY_REDIRECT_URI` with `playlist-read-private playlist-read-collaborative`) or Extended Quota approval, and Spotify-owned editorial playlists (`37i9dQZF...`) are restricted from programmatic track listing by Spotify.

## Per-Server Settings (`/setup`)

Configured per guild and persisted in PostgreSQL (`GuildSettings`):

- `/setup volume`, `/setup limits`, `/setup language`, `/setup dj`, `/setup channel`, `/setup panel`, `/setup autoplay`, `/setup filters`, `/setup sources`, `/setup announce`, `/setup 247`, `/setup cooldown`, `/setup idle`, `/setup threshold`, `/setup explicit`, `/setup permissions`, `/setup reset`
- `/setup advanced` keys: `maxVolume`, `maxPerUser`, `maxPlaylist`, `emptySeconds`, `panelRefreshSeconds`, `crossfadeSeconds`, `defaultLoop`, `djOnly`, `fair`, `panelColor` (`#RRGGBB`), `restrictedChannels`, `managerRoleIds`, `djRoleIds`, `logChannelId`.
