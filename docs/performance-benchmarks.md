# Performance Benchmarks & Latency Architecture

## Latency Separation Methodology

**Rainfall Music** measures and reports **internal state/cache processing latency** separately from **storage** and **external network/provider RTT**:

1. **Internal Processing Latency**: Pure TypeScript state transitions, queue mutations, and LRU cache hits (`benchmarks/engine.ts`).
2. **Storage & Coordination Latency**: PostgreSQL advisory-locked transactions and private Redis lookups (`benchmarks/services.ts` or VPS private-network probe).
3. **External Network & Audio Latency**: Discord REST/Gateway RTT, upstream search/API RTT, and Discord voice UDP jitter.

## Measured In-Memory Benchmarks

Recorded via `pnpm benchmark` (`benchmarks/engine.ts`) and saved in [docs/engine-benchmark.json](engine-benchmark.json):

- **Host**: `win32 10.0.26300 x64`, `AMD Ryzen 7 9700X 8-Core Processor`, 8 logical CPUs, 31 GiB RAM, Node.js `v26.14.0`
- **Dataset**: 1,000-track active queue, 2,000 warmup iterations, 10,000 measured samples per operation (microseconds per operation)

| Operation                                         | p50      | p95      | p99      | Engineering Target |
| ------------------------------------------------- | -------- | -------- | -------- | ------------------ |
| Pause transition (`transition(pause)`)            | `0.1 µs` | `0.3 µs` | `0.9 µs` | `< 10 ms`          |
| Move last queue item to first (1,000-track queue) | `0.3 µs` | `0.5 µs` | `0.7 µs` | `< 10 ms`          |
| Skip current track                                | `0.4 µs` | `2.0 µs` | `3.9 µs` | `< 10 ms`          |
| In-memory provider cache hit (`Resolver.search`)  | `0.5 µs` | `0.8 µs` | `1.2 µs` | `< 50 ms`          |

## Measured Private Docker Network VPS Probes

Measured inside the Ubuntu production Docker network (`sonata_private`, external provider HTTP RTT included):

| Probe / Recovery Check                         | Observed Result                    | Notes                                                                               |
| ---------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------- |
| Redis `PING` RTT                               | `0.14–0.62 ms` (`connect 5.43 ms`) | Dedicated private `redis:8.12.1-alpine`                                             |
| Lavalink `/v4/info`                            | `37.7 ms`                          | Self-hosted `Lavalink 4.2.2`                                                        |
| `ytmsearch:Blinding Lights`                    | `470.5 ms` (`20` tracks)           | `youtube-plugin@1.18.2`                                                             |
| `ytsearch:Sanson Ki Mala`                      | `567.3 ms` (`20` tracks)           | `youtube-plugin@1.18.2`                                                             |
| `spsearch:Blinding Lights`                     | `394.4 ms` (`10` tracks)           | `lavasrc-plugin@4.8.3` (`preferPartnerApi: false`, `resolveArtistsInSearch: false`) |
| `open.spotify.com/track/...`                   | `273.2 ms`                         | Official Client Credentials + LavaSrc mirror setup                                  |
| Cold container restart (`bot` -> `/readyz`)    | `3.81 s`                           | Includes DB, Redis, Lavalink, and Discord readiness                                 |
| `lavalink` restart -> automatic node reconnect | `11.17 s`                          | Includes Lavalink boot + Shoukaku recovery                                          |

## Implemented Latency Optimizations

- **Immediate Discord ACK**: Modals open synchronously; slash/panel/select interactions `deferReply` immediately before DB or upstream work.
- **Two-Layer Search Cache + In-Flight Deduplication**: 128-entry in-memory LRU cache (`600s` TTL) backed by Redis (`300s` TTL) and `Resolver.pending` coalescing, plus `3600s` Redis lyrics caching and `SpotifyClient` Client Credentials Redis token caching (`expires_in - 60s`).
- **Progressive Playlist Streaming**: Multi-track catalog/manifest imports start playback on Track 1 while resolving remaining tracks asynchronously at bounded concurrency (`<= 4`).
- **SHA-256 Panel Edit Deduplication**: `Panels` skips redundant `message.edit()` REST calls when rendered component JSON has not changed, and pairs event-driven updates (`>= 1.5s` burst guard) with `<t:...:R>` timestamps and `>= 15s` timer intervals.
- **Connection Pooling & Persistent Sockets**: `pg` pool (`max: 12`, keepAlive), persistent Redis socket (`disableOfflineQueue: true`), persistent Lavalink WebSockets, and `Undici` HTTP keep-alive.
