# Performance Benchmarks & Latency Architecture

## Latency Separation Methodology

Sonata deliberately measures and reports **internal state/cache latency** separately from external dependencies:

1. **Internal Processing Latency**: Pure TypeScript state transitions, queue mutations, and LRU cache hits (`benchmarks/engine.ts`).
2. **Storage & Coordination Latency**: PostgreSQL advisory-locked transactions and Redis lookups (`benchmarks/services.ts`, requires live `TEST_DATABASE_URL` + `TEST_REDIS_URL`).
3. **External Network & Audio Latency**: Discord REST/Gateway RTT, upstream music provider search RTT, Lavalink REST/WebSocket RTT, and Discord voice UDP jitter — which depend on network topology and cannot be guaranteed as fixed constants.

## Measured In-Memory Benchmarks

Recorded directly from `pnpm benchmark` (`benchmarks/engine.ts`) on the development workstation and saved to [docs/engine-benchmark.json](engine-benchmark.json):

- **Host**: `win32 10.0.26300 x64`, `AMD Ryzen 7 9700X 8-Core Processor`, 8 logical CPUs, 31 GiB RAM, Node.js `v26.14.0`
- **Dataset**: 1,000-track active queue, 2,000 warmup iterations, 10,000 measured samples per operation (microseconds per operation)

| Operation                                         | p50      | p95      | p99      | Engineering Target |
| ------------------------------------------------- | -------- | -------- | -------- | ------------------ |
| Pause transition (`transition(pause)`)            | `0.1 µs` | `0.3 µs` | `0.9 µs` | `< 10 ms`          |
| Move last queue item to first (1,000-track queue) | `0.5 µs` | `2.5 µs` | `4.7 µs` | `< 10 ms`          |
| Skip current track                                | `0.4 µs` | `0.6 µs` | `1.0 µs` | `< 10 ms`          |
| In-memory provider cache hit (`Resolver.search`)  | `0.5 µs` | `0.8 µs` | `1.2 µs` | `< 50 ms`          |

> **Scope Note**: These figures measure pure in-memory hot paths in a single Node.js process (including timer and GC overhead) and exclude PostgreSQL, Redis, Lavalink, and Discord API network I/O. End-to-end service latency can be measured on target hardware via `TEST_DATABASE_URL=... TEST_REDIS_URL=... tsx benchmarks/services.ts`.

## Implemented Latency Optimizations

- **Immediate Discord ACK**: Modals open directly; all other interactions `deferReply` immediately before any DB query or search lookup.
- **Two-Layer Search Cache + In-Flight Deduplication**: 128-entry in-memory LRU cache (`120s` TTL) backed by Redis (`90s` TTL) plus `Resolver.pending` request coalescing so simultaneous identical queries trigger one upstream lookup.
- **Autoplay Prefetching**: Resolves the next recommendation asynchronously while the current track plays, avoiding end-of-track dead air.
- **Zero-Polling Event Architecture**: State updates push via `EventEmitter` to Discord `Panels` (throttled at `>=1.5s` bursts, `>=15s` progress updates + native Discord `<t:...:R>` timestamps) and to dashboard browsers via SSE (`/events`, 350ms coalesced invalidation).
- **Connection Pooling & Persistent Sockets**: `pg` pool (`max: 12`, keepAlive), persistent Redis socket (`disableOfflineQueue: true`), persistent Lavalink WebSockets, and regional latency-aware node scoring.
