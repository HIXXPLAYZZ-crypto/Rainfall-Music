# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Sonata, **do not open a public GitHub issue**.

Please report security findings privately to the repository maintainer or instance operator with:

- Affected component or file path
- Steps to reproduce or proof of concept
- Potential impact assessment

## Built-In Security Controls

Sonata is engineered with defense-in-depth across Discord, audio ingress, database persistence, and the web dashboard:

1. **SSRF & Direct Media Isolation (`packages/engine/media.ts`)**
   - Only public `https:` URLs on port `443` with no credentials, hashes, or literal IP addresses are permitted.
   - DNS answers are resolved once (`dns.lookup({ all: true, verbatim: true })`), vetted against loopback, private, link-local, carrier-grade NAT, multicast, and special-use IPv6 ranges via `ipaddr.js`, and pinned directly on the TLS socket (`servername` preserved for SNI/certificate validation).
   - Every HTTP redirect (`301/302/303/307/308`) is re-resolved and re-vetted (max 3 hops).
   - Audio payloads are validated via binary container magic bytes (`FLAC`, `RIFF/WAVE`, `OggS`, `ftyp M4A`, `ADTS AAC`, `ID3`/`MPEG MP3`), content-encoding is restricted to `identity`, and download bytes and spool disk usage are strictly capped.
   - Lavalink's generic `http` source manager is **disabled** (`http: false`) and enforced at handshake time (`AudioGateway.ready`) so Lavalink never makes unvetted outbound HTTP requests.

2. **Web Dashboard & OAuth2 (`apps/api/server.ts`)**
   - Discord OAuth2 Authorization Code flow with PKCE (`S256`) and single-use Redis state (`getDel`).
   - Sessions stored in Redis with HMAC-SHA256 signed cookies (`__Host-` prefix when HTTPS, `HttpOnly`, `SameSite=Lax`, `Secure` in production).
   - Strict `Origin` validation, `X-CSRF-Token` verification (constant-time `timingSafeEqual`), `Idempotency-Key` deduplication, per-IP and per-user rate budgets, and strict `Content-Security-Policy` (`frame-ancestors 'none'`).
   - Discord server membership and voice-channel access are re-verified on live queries (`control.actor` with forced member fetch).

3. **Secret & Log Redaction**
   - Startup environment validation (`packages/core/config.ts`) fails fast with field names only — never echoing secret values.
   - Pino logs redact `token`, `password`, `auth`, `secret`, `req.headers.authorization`, and `req.headers.cookie`.
   - Repository CI runs `gitleaks` against tracked source and `pnpm audit --audit-level high`.

4. **Privacy & Data Minimization**
   - Voice conversations are never recorded, transcribed, or stored (`self-deaf` enabled by default).
   - Users can inspect, opt out of, opt in to, export (JSON), or delete all personal library/history data via `/privacy` or the dashboard.

See [docs/security-audit.md](docs/security-audit.md) for the complete security audit report.
