# Music Sources, Spotify & Lavalink Infrastructure

## Supported Providers & Honest Limitations

**Rainfall Music** combines self-hosted **Lavalink v4.2.2** (`youtube-plugin:1.18.2` + `lavasrc-plugin:4.8.3`), native TypeScript **Spotify Web API** resolution (`packages/engine/spotify.ts`), public catalog APIs (`packages/engine/catalog.ts`), and SSRF-pinned direct audio ingestion (`packages/engine/media.ts`):

| Provider                                     | Resolution Method                  | Production Status & Technical Constraints                                                                                                                                                                                                                                                        |
| -------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **YouTube & YouTube Music**                  | `youtube-plugin:1.18.2` (Lavalink) | **Active**. Uses clients `MUSIC`, `ANDROID_VR`, `MWEB`, `WEB`, `WEBEMBEDDED`, `TVHTML5_SIMPLY` (`lavalink.server.sources.youtube: false` disables legacy built-in YouTube source cleanly in favor of the plugin).                                                                                |
| **Spotify Tracks & Search**                  | `LavaSrc 4.8.3` + `SpotifyClient`  | **Active** when `SPOTIFY_CLIENT_ID` & `SPOTIFY_CLIENT_SECRET` are set. Single track links (`open.spotify.com/track/...`, `spotify:track:...`, `spotify.link/...`) and `spsearch:` mirror to `ytmsearch`/`ytsearch`.                                                                              |
| **Spotify Albums & Artist Top Tracks**       | Native `SpotifyClient` (Dev API)   | **Active** with progressive loading. Fetches official album tracks (`/v1/albums/{id}/tracks` paginated) & artist search fallback, starting playback on track 1 and loading remaining tracks asynchronously.                                                                                      |
| **Spotify Playlists**                        | Official API / User OAuth Policy   | **Restricted by Spotify Web API policy.** Standard Client Credentials Dev Mode apps receive `403`/`401` on `/v1/playlists/{id}/items`; full playlist access requires user OAuth (`SPOTIFY_REDIRECT_URI`) or Extended Quota Mode. Editorial `37i9dQZF...` playlists remain restricted by Spotify. |
| **Apple Music & Deezer**                     | Catalog Metadata APIs + Search     | Resolves via Deezer public JSON API / iTunes Lookup + MusicBrainz (`MUSICBRAINZ_CONTACT`), then streams matching audio progressively from active playback sources (`ytmusic`/`youtube`). Built-in LavaSrc decryptors remain disabled unless configured.                                          |
| **Bandcamp & Twitch**                        | Lavalink Built-In Sources          | **Active** for public `/track/`, `/album/`, Twitch channels, and `/videos/<id>`.                                                                                                                                                                                                                 |
| **SoundCloud**                               | Lavaplayer (`Lavalink 4.2.2`)      | **Limited upstream.** Bundled `lavaplayer 2.2.6` currently fails some SoundCloud queries with `Did not detect any supported formats`; `SEARCH_SOURCES` defaults to `ytmusic,youtube,spotify` on VPS deployments.                                                                                 |
| **Direct HTTPS Audio & Discord Attachments** | `MediaStore` (`local: true`)       | **Active** when `MEDIA_DIR` is mounted. Validates `FLAC`, `WAV`, `Ogg`, `M4A`, `AAC`, `MP3` magic bytes, DNS pinning, and `MEDIA_MAX_BYTES` (`<= 100 MiB`).                                                                                                                                      |
| **M3U / M3U8 (non-HLS) / PLS**               | `MediaStore.manifest`              | Resolves up to 8 static HTTPS audio URLs progressively (starts first playable entry immediately). Encrypted `#EXT-X-` HLS segments are rejected by `MediaStore`.                                                                                                                                 |

> [!IMPORTANT]
> **Generic HTTP Source Disabled (`http: false`)**: With `ALLOW_LAVALINK_HTTP=false`, `AudioGateway.ready` enforces at WebSocket handshake that Lavalink's generic `http` source manager is **disabled**. Never enable `http: true` on self-hosted production nodes unless explicitly isolated and required; otherwise Lavalink could bypass `MediaStore` SSRF validation. Arbitrary Shoutcast/Icecast HTTP streams are intentionally blocked by `http: false`; use Twitch, YouTube Live, or SSRF-pinned direct files instead.

## Progressive Playlist Loading & Smart Matching

- **Fast Track-1 Startup (`Resolver.searchProgressive`)**: Multi-track catalog URLs (Spotify albums/artists/playlists, Deezer/Apple collections, `.m3u`/`.pls` manifests) resolve and enqueue the **first playable track** immediately so audio starts without waiting for the whole collection, then resolve remaining tracks asynchronously in batches with bounded concurrency (`<= 4`).
- **Cancellation Safety**: Per-guild generation tokens and `AbortController`s immediately abort in-flight background loading on `/stop`, `/queue clear`, `/leave`, guild disconnect, or worker shutdown.
- **Anti-Cover Ranking (`rankSearchTracks`, `matchCredit`)**: Prioritizes ISRC exact matching, studio audio, `music.youtube.com` / official `- Topic` / `VEVO` / label channels, and duration accuracy while penalizing unrequested covers, slowed/reverb, nightcore, karaoke, remixes, and lyric re-uploads.

## Multi-Node Lavalink v4.2+ Architecture

Configure one or more self-hosted nodes in `LAVALINK_NODES`:

```json
[
  {
    "name": "primary",
    "url": "lavalink:2333",
    "auth": "<LAVALINK_PASSWORD>",
    "secure": false,
    "region": "primary",
    "priority": 10
  }
]
```

### Node Selection & Failover Behavior

- **Compatibility Check**: Requires Lavalink `v4.2+` (with DAVE voice encryption support) and verifies `http: false` unless `ALLOW_LAVALINK_HTTP=true`. Incompatible nodes are disconnected automatically.
- **Latency & Load Scoring (`AudioGateway.ranked`)**: Scores healthy nodes using region mismatch penalty (`+80`), priority weight (`-25 * priority`), playing players, Lavalink CPU load (`* 100`), memory ratio (`* 20`), and REST handshake RTT (`/ 10`).
- **Circuit Breaker & Isolation**: 3 transport/REST failures within 30 seconds isolate a failing node for `15s–60s`; individual track `loadFailed` events trigger per-track failover to another healthy node cleanly without falsely opening the circuit breaker on a healthy node.
- **Graceful Draining**: `/dev drain <node> true` drains players onto the next healthy node while preserving Discord voice sessions and playback positions.
