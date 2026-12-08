# Contributing to Rainfall Music

Thank you for contributing to Rainfall Music.

## Prerequisites

- **Node.js**: `>=26.13.0 <27` (tested on `v26.14.0`)
- **pnpm**: `12.26.0` (`corepack enable` or `npm i -g pnpm@12.26.0`)
- **Docker** (optional for local PostgreSQL, Redis, and Lavalink v4.2+ services)

## Local Development Setup

```bash
pnpm install --frozen-lockfile
pnpm generate
node scripts/init-env.mjs --single
```

Start backing services (PostgreSQL 18, Redis 8, Lavalink 4.2.2) in native service mode:

```bash
# Set MEDIA_DIR (e.g. ./work/media) and localhost endpoints in .env
docker compose --profile local-db -f docker-compose.yml -f infrastructure/native-services.yml up -d postgres redis lavalink
pnpm migrate
pnpm dev
```

## Code Standards

- **Strict TypeScript** (`strict: true`, `NodeNext` ESM imports with `.js` extensions in source).
- **Formatting**: Run `pnpm format` (Prettier) before committing.
- **Linting**: Run `pnpm lint` (ESLint flat config).
- **Zero Fake Implementations**: Do not add stubbed handlers, non-functional buttons, or unverified claims about audio sources or latency.
- **Documentation**: Update `docs/` when adding commands, settings, or operational procedures.

## Verification Checklist

All pull requests must pass:

```bash
pnpm generate
pnpm exec prisma validate
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm build
```

For database and Redis integration tests:

```bash
TEST_DATABASE_URL="postgresql://..." TEST_REDIS_URL="redis://..." pnpm test
```

For Lavalink integration tests:

```bash
TEST_LAVALINK_URL="http://127.0.0.1:2333" TEST_LAVALINK_PASSWORD="..." pnpm test
```
