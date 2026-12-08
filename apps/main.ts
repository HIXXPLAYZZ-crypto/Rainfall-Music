import { resolve } from "node:path";
import { Events, PermissionFlagsBits as P } from "discord.js";
import pino from "pino";
import {
  configFrom,
  isSpotifyLoopbackUri,
  spotifyTokenSecret,
} from "../packages/core/config.js";
import { dbClient, Store } from "../packages/core/store.js";
import {
  memoryRedisClient,
  redisClient,
  Transient,
} from "../packages/core/transient.js";
import { MusicPlatform } from "../packages/core/platform.js";
import { ShardOwnership } from "../packages/core/ownership.js";
import { monitor } from "../packages/core/monitor.js";
import { AudioGateway } from "../packages/engine/index.js";
import type { SearchSource } from "../packages/engine/providers.js";
import { createDiscordClient, createGateway } from "./bot/index.js";
import { createDashboard, createSpotifyCallbackServer } from "./api/server.js";
import { dashboardPort } from "./api/adapter.js";

async function main() {
  const env = configFrom(process.env);
  const logger = pino({
    level: env.LOG_LEVEL,
    redact: [
      "token",
      "password",
      "auth",
      "secret",
      "clientSecret",
      "sessionSecret",
      "access_token",
      "refresh_token",
      "encryptedAccess",
      "encryptedRefresh",
      "code_verifier",
      "*.token",
      "*.password",
      "*.auth",
      "*.access_token",
      "*.refresh_token",
      "*.secret",
      "*.clientSecret",
      "*.sessionSecret",
      "*.access_token",
      "*.refresh_token",
      "*.*.token",
      "*.*.password",
      "*.*.secret",
      "req.headers.authorization",
      "req.headers.cookie",
    ],
  });
  const client = createDiscordClient(
    env.PREFIX_MODE,
    [env.SHARD_ID],
    env.SHARD_COUNT,
  );
  const db = dbClient(env.DATABASE_URL);
  const store = new Store(db, env.defaults);
  const redis = env.REDIS_URL
    ? redisClient(env.REDIS_URL)
    : memoryRedisClient();
  const cache = new Transient(redis);
  const owner = new ShardOwnership(
    env.DATABASE_URL,
    env.DISCORD_APPLICATION_ID,
    env.SHARD_ID,
    env.SHARD_COUNT,
    () => {
      client.destroy();
      void stop(1);
    },
  );
  const teardown: (() => unknown | Promise<unknown>)[] = [];
  let stopping = false;
  let booted = false;

  async function stop(code = 0) {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 15000);
    deadline.unref();
    for (const fn of teardown.reverse()) {
      try {
        await fn();
      } catch {
        logger.error("Shutdown step failed");
        code = 1;
      }
    }
    clearTimeout(deadline);
    process.exitCode = code;
  }

  const sanitizeDetail = (msg: string) =>
    msg
      .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, "$1***@")
      .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer ***")
      .replace(
        /([?&\s](?:token|auth|password|passwd|pwd|key|sig|secret|client_secret|access_token|refresh_token)=)[^&\s]+/gi,
        "$1***",
      )
      .slice(0, 240);
  const report = (scope: string, err: unknown) => {
    metrics.fail(scope);
    logger.warn(
      {
        scope,
        errorType: err instanceof Error ? err.name : "Error",
        ...(err instanceof Error && err.message
          ? { detail: sanitizeDetail(err.message) }
          : {}),
      },
      "Service operation failed",
    );
  };

  let restorePending: Promise<void> | undefined;
  const ensureRestored = async () => {
    if (booted || !client.isReady() || !audio.nodes().some((n) => n.ready))
      return;
    if (!restorePending) {
      restorePending = platform.restore().then(
        () => {
          booted = true;
        },
        (e) => {
          restorePending = undefined;
          report("audio.restore", e);
        },
      );
    }
    await restorePending;
  };

  const audio = new AudioGateway(client, {
    nodes: env.nodes,
    searchSources: env.defaults.searchSources as SearchSource[],
    allowHttpSource: env.ALLOW_LAVALINK_HTTP,
    media: env.MEDIA_DIR
      ? {
          directory: env.MEDIA_DIR,
          nodeDirectory: env.NODE_MEDIA_DIR,
          maxBytes: env.MEDIA_MAX_BYTES,
        }
      : undefined,
    cache: {
      get: (k: string) => cache.key(k),
      set: (k: string, v: string, ttl: number) => cache.put(k, v, ttl),
    },
    ...(env.MUSICBRAINZ_CONTACT
      ? { musicBrainzContact: env.MUSICBRAINZ_CONTACT }
      : {}),
    ...(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET
      ? {
          spotify: {
            clientId: env.SPOTIFY_CLIENT_ID,
            clientSecret: env.SPOTIFY_CLIENT_SECRET,
            redirectUri: env.SPOTIFY_REDIRECT_URI,
            market: env.SPOTIFY_COUNTRY,
            cache: {
              get: (k: string) => cache.key(k),
              set: (k: string, v: string, ttl: number) => cache.put(k, v, ttl),
            },
          },
        }
      : {}),
    onEnd: (id, track, reason, detail) =>
      platform.ended(id, track, reason, detail),
    onPosition: (id, ms, track) => platform.checkpoint(id, ms, track),
    onError: (e) => report("audio.connection", e),
    onCache: (hit) => metrics.cache("resolver", hit),
    onReconnect: (kind) => metrics.reconnect(kind),
    onReady: ensureRestored,
  });

  const metrics = monitor(
    async () => {
      if (
        stopping ||
        !client.isReady() ||
        !redis.isReady ||
        !audio.nodes().some((n) => n.ready)
      )
        return false;
      await db.$queryRaw`SELECT 1`;
      return true;
    },
    () => ({
      guilds: client.guilds.cache.size,
      players: audio.nodes().reduce((sum, n) => sum + n.players, 0),
      nodes: audio.nodes().filter((n) => n.ready).length,
      voice: client.guilds.cache.filter((g) => !!g.members.me?.voice.channelId)
        .size,
      queued: platform.queuedTracks(),
    }),
  );

  const platform: MusicPlatform = new MusicPlatform(store, cache, audio, {
    owners: env.owners,
    owns: (id) => owner.owns(id),
    log: report,
    shutdown: () => {
      void stop();
    },
    metric: metrics.observe,
    count: metrics.command,
    cacheHit: metrics.cache,
    spotifySecret: spotifyTokenSecret(env),
    onPlaybackNotice: async (g, vcId, fallbackId, message) => {
      const guild = client.guilds.cache.get(g);
      const targetId = fallbackId ?? vcId;
      const channel = targetId ? guild?.channels.cache.get(targetId) : null;
      if (
        !channel?.isTextBased() ||
        !channel.isSendable() ||
        !guild?.members.me ||
        !channel
          .permissionsFor(guild.members.me)
          ?.has([P.ViewChannel, P.SendMessages])
      ) {
        return;
      }
      await channel.send({
        content: message.slice(0, 1800),
        allowedMentions: { parse: [] },
      });
    },
    lyrics: {
      directory: env.LYRICS_DIRECTORY,
      endpoint: env.LYRICS_ENDPOINT,
      token: env.LYRICS_TOKEN,
    },
    audit: async (g, channelId, actorId, cmd) => {
      const guild = client.guilds.cache.get(g);
      const channel = guild?.channels.cache.get(channelId);
      if (
        !channel?.isTextBased() ||
        !channel.isSendable() ||
        !guild?.members.me ||
        !channel
          .permissionsFor(guild.members.me)
          ?.has([P.ViewChannel, P.SendMessages])
      ) {
        return;
      }
      await channel.send({
        content: "Music control · " + cmd + " · user " + actorId,
        allowedMentions: { parse: [] },
      });
    },
    actor: async (g, u) => {
      const member = client.guilds.cache.get(g)?.members.cache.get(u);
      if (member) {
        const { memberActor } = await import("./bot/control.js");
        return memberActor(member);
      }
      return gateway.actor(g, u);
    },
  });

  const gateway = createGateway(client, platform, {
    applicationId: env.DISCORD_APPLICATION_ID,
    ownerIds: env.owners,
    prefix: env.PREFIX ?? env.defaults.prefix,
    prefixMode: env.PREFIX_MODE,
    defaultLanguage: env.DEFAULT_LANGUAGE,
    developmentGuildId: env.DEV_GUILD_ID,
    supportUrl: env.SUPPORT_URL,
    onError: report,
  });

  const onRejection = (reason: unknown) => report("process.rejection", reason);
  const onException = (err: unknown) => report("process.exception", err);
  process.on("unhandledRejection", onRejection);
  process.on("uncaughtException", onException);

  redis.on("error", (e) => report("redis.connection", e));
  client.on(Events.Error, (e) => report("discord.gateway", e));
  client.once(Events.ClientReady, () => {
    void ensureRestored();
  });
  teardown.push(
    () => {
      process.off("unhandledRejection", onRejection);
      process.off("uncaughtException", onException);
    },
    () => db.$disconnect(),
    () => owner.close(),
    async () => {
      if (redis.isOpen) await redis.close();
    },
    () => client.destroy(),
    () => audio.close(),
    () => platform.close(),
    () => gateway.stop(),
  );

  const step = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      const detail = err instanceof Error ? err.message : "";
      if (/^(Another worker|Shard count differs)/.test(detail)) throw err;
      if (
        label === "postgres" &&
        /does not exist|relation .* does not exist/i.test(detail)
      ) {
        throw new Error(
          'Database schema is missing. Run "pnpm migrate" before starting the bot.',
        );
      }
      if (label === "postgres" && /certificate|TLS|SSL/i.test(detail)) {
        throw new Error(
          "PostgreSQL TLS verification failed. Provide your provider CA certificate (NODE_EXTRA_CA_CERTS) or append ?uselibpqcompat=true&sslmode=require to DATABASE_URL.",
        );
      }
      if (
        label === "postgres" &&
        /password authentication|ENOIDENTIFIER|28P01/i.test(detail)
      ) {
        throw new Error(
          "PostgreSQL authentication failed. Verify the username (e.g. postgres.<project-ref> for Supabase session pooler) and password in DATABASE_URL.",
        );
      }
      if (label === "discord" && /disallowed intents/i.test(detail)) {
        throw new Error(
          "Discord gateway rejected Message Content Intent. Enable 'Message Content Intent' under Bot -> Privileged Gateway Intents in the Discord Developer Portal, or set PREFIX_MODE=false in .env.",
        );
      }
      const messages: Record<string, string> = {
        postgres:
          "PostgreSQL is unreachable or rejected credentials. Start PostgreSQL and verify DATABASE_URL.",
        redis:
          "Redis is unreachable or rejected credentials. Start Redis and verify REDIS_URL.",
        discord:
          "Discord gateway login failed. Verify DISCORD_TOKEN and enabled bot intents.",
      };
      throw new Error(messages[label] ?? "Startup failed at " + label + ".");
    }
  };

  try {
    await step("postgres", () => owner.claim());
    await step("postgres", () => db.$connect());
    await step("redis", () => redis.connect());
    if (!env.REDIS_URL) {
      logger.info(
        "REDIS_URL not set; running with single-instance in-memory transient store",
      );
    }
    gateway.start();
    metrics.server.listen(env.METRICS_PORT, env.METRICS_HOST);
    teardown.push(() => {
      metrics.server.closeAllConnections();
      metrics.server.close();
    });
    if (env.DASHBOARD_ENABLED) {
      const web = createDashboard(
        {
          origin: env.DASHBOARD_URL!,
          clientId: env.DISCORD_APPLICATION_ID,
          clientSecret: env.DISCORD_CLIENT_SECRET!,
          sessionSecret: env.SESSION_SECRET!,
          assetsDir: resolve("dist/dashboard"),
          kv: cache.kv(),
          spotifyCallback: (p) => platform.completeSpotifyOAuth(p),
          log: (event, requestId) =>
            logger.info({ event, requestId }, "Dashboard request"),
        },
        dashboardPort(platform, gateway, client, env.owners),
      );
      web.listen(env.PORT);
      teardown.push(() => {
        web.closeAllConnections();
        web.close();
      });
    }
    if (env.SPOTIFY_REDIRECT_URI) {
      const spUrl = new URL(env.SPOTIFY_REDIRECT_URI);
      const loopback = isSpotifyLoopbackUri(env.SPOTIFY_REDIRECT_URI);
      const spPort = loopback
        ? spUrl.port
          ? Number(spUrl.port)
          : 80
        : env.PORT;
      const samePort = env.DASHBOARD_ENABLED && spPort === env.PORT;
      if (!samePort && spPort >= 1024 && spPort <= 65535) {
        const spHost =
          !loopback && env.METRICS_HOST === "0.0.0.0" ? "0.0.0.0" : "127.0.0.1";
        const spServer = createSpotifyCallbackServer({
          origin: spUrl.origin,
          path: spUrl.pathname,
          completeSpotifyOAuth: (p) => platform.completeSpotifyOAuth(p),
          log: (event, requestId) =>
            logger.info({ event, requestId }, "Spotify OAuth callback"),
        });
        spServer.on("error", (err) => {
          logger.warn(
            { err: err instanceof Error ? err.message : "listen error" },
            "Spotify OAuth callback listener unavailable; modal completion remains active",
          );
        });
        spServer.listen(spPort, spHost);
        teardown.push(() => {
          spServer.closeAllConnections();
          spServer.close();
        });
      }
    }
    const cleanup = () => {
      if (env.SHARD_ID === 0)
        void store
          .cleanup(env.RETENTION_DAYS)
          .catch((e) => report("database.retention", e));
    };
    cleanup();
    const timer = setInterval(cleanup, 86400000);
    timer.unref();
    teardown.push(() => clearInterval(timer));
    process.once("SIGTERM", () => {
      void stop();
    });
    process.once("SIGINT", () => {
      void stop();
    });
    await step("discord", () => client.login(env.DISCORD_TOKEN));
    logger.info({ shard: env.SHARD_ID }, "Discord worker started");
  } catch (e) {
    await stop(1);
    throw e;
  }
}

main().catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : "Startup failed";
  const safe =
    /^(Check |Dashboard requires|LAVALINK_NODES|OWNER_IDS|Another worker|Shard count differs|Database schema|PostgreSQL is|Redis is|Discord gateway|Startup failed at)/.test(
      msg,
    );
  console.error(
    safe
      ? msg
      : "Startup failed. Check service availability, migrations and credentials.",
  );
  process.exitCode = 1;
});
