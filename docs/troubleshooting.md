# Troubleshooting Guide

## Startup Errors

- **`Check environment variables: ...`**: One or more required `.env` variables failed Zod validation. Run `pnpm preflight` (or inspect field names) without exposing values.
- **`Cannot find module '.prisma/client/default'`**: Run `pnpm generate` after `pnpm install`.
- **`Another worker owns this Discord shard.`**: Another instance holds the PostgreSQL advisory lock for `SHARD_ID`. Stop duplicate workers before starting.
- **`Shard count differs from the deployment.`**: `SHARD_COUNT` changed without updating the `Deployment` row cleanly.

## Audio, Spotify & Lavalink Issues

- **`Audio nodes require a compatible DAVE-capable Lavalink v4.2+ build.`**: Run Lavalink `4.2.2+` (supporting Discord DAVE voice encryption).
- **`Disable the generic HTTP source on all nodes before enabling playback.`**: Keep `lavalink.server.sources.http: false` in [infrastructure/lavalink/application.yml](../infrastructure/lavalink/application.yml) and `ALLOW_LAVALINK_HTTP=false`.
- **Spotify album works, playlist fails with policy error**: Spotify Web API blocks batch `/v1/tracks?ids=` and `/v1/playlists/{id}/items` for unauthenticated Client Credentials in Development Mode; configure `SPOTIFY_REDIRECT_URI` for user OAuth (non-editorial playlists) or paste individual track URLs / search terms.
- **Lavalink crashes on `Deezer master key must be set` or `JioSaavn secretKey`**: Leave `plugins.lavasrc.sources.deezer: false` and `jiosaavn: false` unless valid provider keys are configured (Deezer public URLs still resolve through [catalog.ts](../packages/engine/catalog.ts)).
- **`The media host resolved to a restricted address.`**: Intentional SSRF guard blocking private/loopback/link-local targets or literal IPs.

## Discord Panel & Voice Issues

- **Panel does not appear in voice chat**: Run `/diagnostics` inside your voice channel. Grant `ViewChannel`, `SendMessages`, and `ReadMessageHistory` in the voice channel's text chat — or set a fallback with `/setup channel`.
- **`The player has changed. Use the latest panel.`**: Normal optimistic revision check after a track/queue mutation. Use the latest panel message.
- **Bot joins Stage channel muted**: Grant speaker permissions or let `Panels` automatically call `setRequestToSpeak(true)`.
- **Unexpected command error `(ref: xxxxxxxx)`**: Match the 8-hex `ref` in redacted bot container logs (`docker compose logs bot | grep <ref>`).

## Web Dashboard Issues

- **`Your sign-in request expired. Start again.`**: PKCE state mismatch or 10-minute Redis login window expired. Ensure `DASHBOARD_URL` matches the exact public HTTPS origin and cookies are allowed.
- **`Close an extra dashboard tab to reconnect.`**: SSE streams are capped at 3 per user and 2048 global connections.
- **SSE live sync stalls behind reverse proxy**: Ensure `flush_interval -1` (Caddy) or `proxy_buffering off` (Nginx) is active.
