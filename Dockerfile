FROM node:26.14.0-bookworm-slim AS base
ENV PNPM_HOME=/opt/pnpm PATH=/opt/pnpm:$PATH
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates libatomic1 ffmpeg && rm -rf /var/lib/apt/lists/* && npm install --global pnpm@12.26.0
WORKDIR /app
FROM base AS development
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm generate
CMD ["pnpm","dev"]
FROM development AS build
RUN pnpm typecheck && pnpm build
FROM base AS production
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
COPY package.json pnpm-workspace.yaml prisma.config.ts ./
RUN mkdir -p /media && chown node:node /media
USER node
CMD ["node","dist/apps/main.js"]
