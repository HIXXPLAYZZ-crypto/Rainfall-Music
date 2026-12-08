# Voice Channel Control Panel & Dashboard

**Rainfall Music** creates a single authoritative interactive control panel directly inside the text chat of the active Discord voice channel using **Discord Components V2** (`ContainerBuilder`, `SectionBuilder`, `ThumbnailBuilder`, `TextDisplayBuilder`, `ActionRowBuilder`).

## Displayed Panel Information

1. **Header & Artwork Section**:
   - `Rainfall Music` status heading (`Playing`, `Paused`, or `Player idle`)
   - Current track title, artist, and album (Markdown-escaped and mention-sanitized)
   - Validated HTTPS album artwork thumbnail
2. **Telemetry, Progress & Queue Preview**:
   - Elapsed time, 12-segment progress bar (`━━━━━●──────`), total duration, and live Discord countdown timestamp (`<t:END_EPOCH:R>`) on seekable tracks, or `● Live` on streams
   - Requester mention (`<@userId>`) and public source label (zero node names or internal addresses)
   - Volume %, Queue count, Repeat mode, Shuffle, Autoplay, Crossfade (`> 0s`), Active audio filters, and Voice status
   - **UP NEXT Preview**: Up to 5 queued tracks (`01.`–`05.`) with artist and duration, plus total queued tracks and remaining duration
   - **Progressive Import Indicator**: Displays live `Importing playlist · loaded/total (skipped)` while multi-track catalog imports stream asynchronously
   - **Sanitized Warnings**: Server mute, Stage speaker suppression, sanitized track-unavailable alerts, or fallback notice

## Interactive Controls

- **Primary Transport Row**: `Previous` | `Pause` / `Resume` | `Skip` | `Stop`
- **Quick Control Row**: `− 5%` | `+ 5%` | `Queue` | `Add music` (modal)
- **More Controls Menu** (`25` items):
  - `Add music` (modal), `Search` (modal -> ephemeral `pick` menu), `Previous`, `Restart`, `Seek to time` (modal), `Rewind 15 seconds`, `Forward 15 seconds`, `Mute / unmute`, `Shuffle`, `Repeat`, `Autoplay`, `Queue` (paginated), `Remove a track` (modal), `Move a track` (modal), `Jump to a track` (modal), `Clear queue`, `Lyrics` (paginated), `Filters` (pre-selected multi-select + Reset), `Equalizer presets` (single-select + Reset), `Vote skip`, `Favorite`, `Favorites` (paginated), `Settings`, `Disconnect`, `Refresh panel`.

## Persistence, Fallback & Rate-Limit Optimization

- **Single Authoritative Message**: Tracked in PostgreSQL (`ControlPanel`) and deduplicated during creation with Discord `enforceNonce` + SHA-256 generation keys.
- **Identical-Edit Skipping & Coalescing**: Concurrent updates coalesce (`>= 1.5s` burst throttle, `>= 15s` configurable progress timer, `0` when paused/idle). Scheduled background syncs hash rendered components (`sha256`) and skip redundant `message.edit()` calls when nothing changed (`Refresh panel` forces an update).
- **Automatic Recovery**: Recreates panels on `MessageDelete`/`MessageBulkDelete` or downtime (`ClientReady`), and moves the panel cleanly while deleting the retired panel on voice channel switches.
- **Fallback Channel Privacy**: When VC text chat lacks permissions, the panel uses `/setup channel` fallback and hides track title, requester, and queue details from the shared fallback message; interactive replies remain ephemeral to authorized voice listeners.
- **Stale & Access Checks**: Component `custom_id`s encode `mix:<revision>:<action>[:<origin>]` and validate voice membership, message ownership, and optimistic revision cleanly.

## Optional Web Dashboard (`apps/dashboard`)

When `DASHBOARD_ENABLED=true`, authorized Discord users access 13 SPA views (`Player`, `Queue`, `Playlists`, `Library`, `History`, `Listening stats`, `Audio filters`, `DJ permissions`, `Server settings`, `System status`, `Operator`, `Guide`, `Privacy`) backed by SSE live sync (`/api/guilds/:id/events`) and Discord voice-channel access enforcement.
