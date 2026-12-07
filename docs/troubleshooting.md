# Troubleshooting Guide

## Startup Errors

- **`Check environment variables: ...`**: One or more required `.env` variables failed Zod validation. Run `pnpm preflight` to inspect exact missing or malformed keys.
- **`Cannot find module '.prisma/client/default'`**: Run `pnpm generate` to regenerate Prisma Client after `pnpm install`.
- **`Another worker owns this Discord shard.`**: Another instance holds the PostgreSQL advisory lock for `SHARD_ID`. Stop the old worker before starting a new one on the same shard.
- **`Shard count differs from the deployment.`**: `SHARD_COUNT` changed without updating the `Deployment` row. Perform an offline reshard rather than mixing shard counts across live workers.

## Audio & Lavalink Issues

- **`Audio nodes require a compatible DAVE-capable Lavalink v4.2+ build.`**: Upgrade your Lavalink server to `4.2.2+` (supporting Discord's DAVE voice encryption protocol).
- **`Disable the generic HTTP source on all nodes before enabling playback.`**: Set `lavalink.server.sources.http: false` in `infrastructure/lavalink/application.yml`.
- **`MusicBrainz catalog metadata is disabled on this deployment.`**: Set `MUSICBRAINZ_CONTACT=mailto:ops@example.org` (or project URL) in `.env` to enable ISRC / Spotify / Apple Music / Deezer metadata resolution.
- **`Direct media is disabled on this deployment.`**: Set `MEDIA_DIR` and `NODE_MEDIA_DIR` and verify `local: true` in `application.yml`.
- **`The media host resolved to a restricted address.`**: Intentional SSRF block — direct media URLs cannot point to localhost, private RFC1918 ranges, link-local metadata endpoints (`169.254.169.254`), or literal IP addresses.

## Discord Panel & Voice Issues

- **Panel does not appear in voice chat**: Check `/diagnostics` inside your voice channel. The bot needs `ViewChannel`, `SendMessages`, and `ReadMessageHistory` in the voice channel's text chat — or configure a fallback via `/setup channel`.
- **`The player has changed. Use the latest panel.`**: Normal stale-interaction protection after a track or queue changed. Interact with the latest panel message.
- **Bot joins stage channel muted**: Ensure the bot has `Request to Speak` / stage speaker permissions (`Panels` automatically calls `setRequestToSpeak(true)` when suppressed in Stage channels).

## Web Dashboard Issues

- **`Your sign-in request expired. Start again.`**: Single-use PKCE cookie/state mismatch or Redis expired the 10-minute login flow. Ensure cookies are enabled and `DASHBOARD_URL` matches the exact public HTTPS origin.
- **`Close an extra dashboard tab to reconnect.`**: Concurrent SSE streams are capped at 3 per user and 2048 global connections to protect event-loop/socket capacity.
- **SSE live sync stalls behind reverse proxy**: Ensure `flush_interval -1` (Caddy) or `proxy_buffering off` (Nginx) is enabled.
