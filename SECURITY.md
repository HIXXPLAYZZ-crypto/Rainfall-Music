# Security & Privacy Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **Rainfall Music**, **do not open a public GitHub issue**.

Contact the repository maintainer or private instance operator directly (through your private operator channel rather than public Discord servers or GitHub issues) with:

- Affected component or file path
- Steps to reproduce or proof of concept
- Potential impact assessment

## Built-In Security Controls

Rainfall Music implements defense-in-depth across Discord interactions, upstream audio/metadata ingress, database persistence, logging, and the optional web dashboard:

1. **SSRF & Direct Media Isolation ([media.ts](packages/engine/media.ts), [spotify.ts](packages/engine/spotify.ts))**
   - Only public `https:` URLs on port `443` with no embedded credentials, URL hashes, or literal IP addresses are permitted.
   - DNS answers are resolved once (`dns.lookup({ all: true, verbatim: true })`), checked against loopback, RFC1918 private, link-local (`169.254.0.0/16`), CGNAT, multicast, and special-use IPv6 ranges via `ipaddr.js`, and pinned directly on the TLS socket (`servername` preserved for SNI validation).
   - Redirect chains (`spotify.link`/`spoti.fi` expansion and media hops) are capped (`<= 3` hops) and validated on every hop.
   - Audio downloads enforce container magic bytes (`FLAC`, `RIFF/WAVE`, `OggS`, `ftyp M4A`, `ADTS AAC`, `ID3`/`MPEG MP3`), reject compressed `content-encoding`, and cap byte size & disk spool capacity.
   - Lavalink's generic `http` source manager is disabled (`http: false`) and verified at WebSocket handshake (`AudioGateway.ready`).

2. **Public Infrastructure Isolation & Error Sanitization ([control.ts](apps/bot/control.ts), [platform.ts](packages/core/platform.ts), [interactions.ts](apps/bot/interactions.ts))**
   - Public and server-facing commands (`/status`, `/nodeinfo`, `/stats`) never expose internal Lavalink node names, regions, hostnames, IP addresses, database URIs, Redis URLs, filesystem paths, or raw Java/HTTP stack traces.
   - Control panel warnings strip node names, URLs, and raw exception strings before display.
   - Unexpected interaction/prefix failures generate an opaque 8-character hex reference ID (`ref`) for correlated server log inspection while showing only localized generic error messages in Discord.

3. **Web Dashboard & OAuth2 Security ([server.ts](apps/api/server.ts), [adapter.ts](apps/api/adapter.ts))**
   - Discord OAuth2 Authorization Code flow with PKCE (`S256`), single-use Redis flow state (`getDel`), HMAC-SHA256 signed cookies (`__Host-` on HTTPS, `HttpOnly`, `SameSite=Lax`), immediate OAuth access token revocation after guild sync, and AES-256-GCM sealing helpers for optional encrypted OAuth tokens.
   - Strict `Origin` validation, constant-time `X-CSRF-Token` verification, `Idempotency-Key` deduplication, per-IP and per-user rate budgets, and strict `Content-Security-Policy` (`frame-ancestors 'none'`).

4. **Secret Management & Structured Log Redaction ([apps/main.ts](apps/main.ts))**
   - Environment validation ([config.ts](packages/core/config.ts)) fails fast with variable field paths only.
   - Pino redacts nested secret keys (`token`, `password`, `auth`, `secret`, `clientSecret`, `sessionSecret`, `access_token`, `refresh_token`), `authorization`/`cookie` headers, multi-scheme URI credentials (`postgresql://`, `redis://`, `https://`), `Bearer` tokens, and sensitive query parameters.
   - Production `.env` and host backups are stored with `0600` / `0700` file permissions outside Git and `.dockerignore`. Any credentials shared in chat or previously stored with weak permissions must be rotated immediately.

5. **Privacy & Data Retention ([store.ts](packages/core/store.ts), [library.ts](packages/core/library.ts))**
   - Voice audio is never recorded, transcribed, or persisted (`deaf: true`).
   - `/privacy view`, `/privacy optin`, `/privacy optout`, `/privacy export`, and `/privacy delete` let users inspect, toggle, export, or erase personal data (`privacy delete` deletes stored favorites, playlists, interests, listening history, nullifies `AuditLog.actorId`, and records `{ historyEnabled: false }`).
   - `Store.cleanup(RETENTION_DAYS)` prunes `Listen` and `AuditLog` entries older than `RETENTION_DAYS` (default `90`), `Receipt` records older than 24h, and unreferenced `Track` rows.

See [docs/security-audit.md](docs/security-audit.md) for the complete verification audit.
