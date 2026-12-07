# Music Sources & Lavalink Infrastructure

## Direct Audio vs. Metadata-Only Providers

Sonata strictly distinguishes between providers that deliver playable audio through Lavalink and metadata-only catalog links:

| Provider                                     | Support Type                | Requirements & Notes                                                                                                                                                                                                                                                                         |
| -------------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **SoundCloud**                               | Direct Audio                | Enabled by default in `infrastructure/lavalink/application.yml` (`soundcloudFilterOutPreviewTracks: true`).                                                                                                                                                                                  |
| **Bandcamp**                                 | Direct Audio                | Enabled by default for `/track/` and `/album/` URLs.                                                                                                                                                                                                                                         |
| **Twitch**                                   | Direct Live / VOD           | Enabled by default for public channel and video URLs.                                                                                                                                                                                                                                        |
| **YouTube / YouTube Music**                  | Direct Audio (Optional)     | Disabled by default (`youtube: false`) because official YouTube Lavalink support requires the `youtube-source` plugin and operator-configured compliance/PO-token handling. Enable on your Lavalink node and add `youtube` / `ytmusic` to `SEARCH_SOURCES` or `/setup sources` if permitted. |
| **Direct HTTPS Audio & Discord Attachments** | Direct Audio (`MediaStore`) | Supports `MP3`, `WAV`, `FLAC`, `OGG`, `AAC`, `M4A`. Requires `MEDIA_DIR` + `local: true` on Lavalink. Vetted via DNS pinning and magic-byte verification.                                                                                                                                    |
| **M3U / M3U8 (non-HLS) / PLS**               | Direct Playlist             | Static manifest links containing 1–8 HTTPS audio URLs. Nested playlists and `#EXT-X-` HLS segments are rejected by `MediaStore` unless handled by a native Lavalink source.                                                                                                                  |
| **Spotify, Apple Music, Deezer, ISRC**       | **Metadata-Only**           | **Never bypasses DRM.** Requires `MUSICBRAINZ_CONTACT` to look up track/album credits via MusicBrainz, Deezer public API, iTunes Lookup API, or Spotify oEmbed, then resolves matching tracks on your enabled playable audio sources (`soundcloud`, `youtube`, `ytmusic`).                   |

> [!IMPORTANT]
> **Generic HTTP Source Disabled (`http: false`)**: By default (`ALLOW_LAVALINK_HTTP=false`), Sonata verifies at Lavalink handshake (`AudioGateway.ready`) that Lavalink's generic `http` source manager is **disabled**. Leaving `http: true` on a self-hosted node would allow Lavalink to make unvetted outbound requests without Sonata's SSRF protection. If you connect to a third-party or public Lavalink node where you do not control `application.yml`, set `ALLOW_LAVALINK_HTTP=true` in `.env` (note `Resolver` still restricts routes to allowlisted providers, and public nodes should only be used for testing/development). As a result, un-sized arbitrary Shoutcast/Icecast HTTP streams cannot be played via `MediaStore`; use Twitch, YouTube Live, or SoundCloud live streams for live radio.

## Multi-Node Lavalink v4.2+ Architecture

Configure multiple nodes in `LAVALINK_NODES`:

```json
[
  {
    "name": "us-east-1",
    "url": "ll-us.internal:2333",
    "auth": "secret-1",
    "region": "us-east",
    "priority": 2
  },
  {
    "name": "eu-central-1",
    "url": "ll-eu.internal:2333",
    "auth": "secret-2",
    "region": "eu-central",
    "priority": 1
  }
]
```

### Node Selection & Failover Behavior

- **Compatibility Check**: Requires Lavalink `v4.2+` (with DAVE voice encryption support) and verifies `http` is disabled. Incompatible nodes are disconnected automatically.
- **Latency & Load Scoring**: Ranks healthy nodes by voice region match (`+80` penalty for mismatch), configured priority (`-5 * priority`), playing players, Lavalink CPU load, memory ratio, and REST handshake latency.
- **Circuit Breaker**: 3 consecutive REST/transport errors within 30 seconds trip the node's circuit breaker for `15s–60s`, isolating failing nodes before searches or players route to them.
- **Graceful Draining & Recovery**: `/dev drain <node> true` drains players onto the next healthy node while preserving Discord voice session state and track position.
