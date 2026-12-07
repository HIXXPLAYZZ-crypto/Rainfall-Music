# Security Audit Report

**Audit Date**: December 8, 2026  
**Scope**: Application source (`apps/`, `packages/`), infrastructure configuration (`docker-compose.yml`, `Dockerfile`, `infrastructure/`), CI pipeline (`.github/workflows/check.yml`), and dependencies (`pnpm audit`).

## 1. Dependency Vulnerability Scan

- Command executed: `pnpm audit --audit-level high`
- Result: **No known vulnerabilities found** (exit code `0`).
- Lockfile pinning: `pnpm-lock.yaml` with `pnpm install --frozen-lockfile` enforced in Docker builds and GitHub Actions.

## 2. Verified Security Controls

| Domain                                     | Mechanism                                                                                                                                                                                                                                          | Verified Location                                                                                                                                                     |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **SSRF Protection**                        | `checkedUrl`, `publicAddress` (`ipaddr.js`), single DNS lookup + pinned TLS connection, redirect re-validation (max 3), `http: false` enforced at Lavalink handshake                                                                               | [media.ts](../packages/engine/media.ts), [gateway.ts](../packages/engine/gateway.ts)                                                                                  |
| **Payload & Resource Limits**              | `BoundedRest` 4 MiB cap; `MediaStore` 24 MiB file cap & 1 GiB spool cap; magic-byte container validation (`FLAC/WAV/OGG/M4A/AAC/MP3`); `96 KiB` lyrics cap; `8 KiB` API JSON cap                                                                   | [providers.ts](../packages/engine/providers.ts), [media.ts](../packages/engine/media.ts), [lyrics.ts](../packages/core/lyrics.ts), [server.ts](../apps/api/server.ts) |
| **OAuth2 & Session Security**              | PKCE `S256`, single-use `getDel` state in Redis, HMAC-SHA256 signed cookies (`__Host-` on HTTPS, `HttpOnly`, `SameSite=Lax`, 8h TTL), OAuth access token revoked immediately after profile fetch                                                   | [server.ts](../apps/api/server.ts)                                                                                                                                    |
| **CSRF & Injection Prevention**            | Exact `Origin` header check + constant-time `X-CSRF-Token` (`timingSafeEqual`); `Idempotency-Key` UUID check; Zod strict schemas; Prisma parameterized queries (`$queryRaw` tagged templates); `allowedMentions: { parse: [] }` & `escapeMarkdown` | [server.ts](../apps/api/server.ts), [library.ts](../packages/core/library.ts), [panel.ts](../apps/bot/panel.ts)                                                       |
| **HTTP Security Headers**                  | `X-Frame-Options: DENY`, `Content-Security-Policy` (`frame-ancestors 'none'`, `base-uri 'none'`, `object-src 'none'`, strict `img-src` allowlist), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, HSTS on HTTPS                | [server.ts](../apps/api/server.ts)                                                                                                                                    |
| **Rate Limiting & Anti-Abuse**             | Redis `SET PX NX` per-user command cooldowns; API `RequestBudget` (60/min login, 180/min reads, 40/min mutations per user); SSE max 3/user and 2048 global; serial lane pending cap (`256`)                                                        | [transient.ts](../packages/core/transient.ts), [server.ts](../apps/api/server.ts), [platform.ts](../packages/core/platform.ts)                                        |
| **Secret Redaction & Container Hardening** | Pino redaction for tokens/passwords/cookies; safe startup error formatting; non-root `USER node`; `no-new-privileges: true`; private internal Docker network for Postgres/Redis/Lavalink                                                           | [main.ts](../apps/main.ts), [Dockerfile](../Dockerfile), [docker-compose.yml](../docker-compose.yml)                                                                  |

## 3. Residual Operational Considerations

1. **External Artwork Referrer / IP Disclosure**: Browser clients loading album artwork from allowlisted HTTPS CDNs (`i.ytimg.com`, `i1.sndcdn.com`, `i.scdn.co`, `cdn.discordapp.com`, `f4.bcbits.com`, `static-cdn.jtvnw.net`) contact those CDNs with `referrerPolicy="no-referrer"`.
2. **YouTube / Third-Party Source Compliance**: YouTube is disabled by default in `application.yml`. Operators enabling third-party Lavalink plugins are responsible for compliance with upstream terms and rate limits.
3. **Secret Scanning in CI**: `.github/workflows/check.yml` runs `gitleaks` on tracked git source; local workstations without Docker did not run `gitleaks` directly in this session.
