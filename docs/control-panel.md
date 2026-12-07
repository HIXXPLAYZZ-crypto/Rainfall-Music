# Voice Channel Control Panel

Sonata places a single authoritative interactive control panel directly inside the text chat of the active Discord voice channel using **Discord Components V2** (`ContainerBuilder`, `SectionBuilder`, `ThumbnailBuilder`, `TextDisplayBuilder`, `ActionRowBuilder`).

## Displayed Information

1. **Header & Artwork Section**:
   - Playback status (`Now playing`, `Paused`, or `Player idle`)
   - Current track title, artist, and album (Markdown-escaped and mention-sanitized)
   - Album artwork thumbnail (HTTPS validated)
2. **Telemetry & Mode Summary**:
   - Elapsed time, 12-segment visual progress bar (`━━━━━●──────`), total duration, and live Discord relative timestamp (`<t:END_EPOCH:R>`) when playing non-live tracks
   - Requested-by mention (`<@userId>`) and resolved audio source
   - Volume %, Queue count, Repeat mode, Shuffle, Autoplay, Crossfade (when `> 0s`)
   - Active audio filters, Voice connection status, and Up Next track preview
   - Playback warnings (e.g., Server muted, Stage speaker permission pending, or fallback notice)

## Interactive Controls

- **Primary Transport Row**: `Previous` | `Pause` / `Resume` | `Skip` | `Stop`
- **Quick Control Row**: `− 5%` | `+ 5%` | `Queue` | `Add music` (opens modal)
- **More Controls Menu** (`23` items):
  - `Add music` (modal), `Search` (modal), `Previous`, `Restart`, `Seek to time` (modal), `Rewind 15 seconds`, `Forward 15 seconds`, `Mute / unmute`, `Shuffle`, `Repeat`, `Autoplay`, `Queue`, `Remove a track` (modal), `Move a track` (modal), `Jump to a track` (modal), `Clear queue`, `Lyrics`, `Filters` (opens multi-select filter menu + reset button), `Favorite`, `Favorites`, `Settings`, `Disconnect`, `Refresh panel`.

## Persistence, Fallback & Rate-Limit Optimization

- **Single Authoritative Message**: Tracked in PostgreSQL (`ControlPanel`) and deduplicated during creation with Discord `enforceNonce` + SHA-256 generation keys.
- **No 1-Second Edit Spam**: Progress updates happen immediately on state events (track change, pause/resume, seek, filter, volume) and on a configurable background refresh interval (`panelRefreshSeconds`, minimum `15s`, default `30s`) combined with native Discord `<t:...:R>` countdown timestamps.
- **Automatic Recovery**:
  - Recreates panels deleted via single delete (`MessageDelete`), bulk delete (`MessageBulkDelete`), or during downtime.
  - Restores panels for active sessions on bot startup (`ClientReady`).
  - Relocates the panel and deletes the retired message when moving between voice channels.
- **Fallback Channel Privacy**: If the voice channel text chat is missing `ViewChannel`, `SendMessages`, or `ReadMessageHistory` permissions, the panel moves to the configured `/setup channel` fallback and deliberately hides track titles, requester names, and queue metadata from the shared fallback message — interactions still reply privately (ephemeral) to valid voice listeners.
- **Stale & Concurrency Protection**: Every button/select/modal `custom_id` encodes `mix:<revision>:<action>[:<originMessageId>]`. Outdated interactions or users outside the active voice channel receive a localized ephemeral error.
