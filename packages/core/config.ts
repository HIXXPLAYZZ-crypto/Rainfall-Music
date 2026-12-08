import { z } from "zod";
import { defaults, locales } from "./settings.js";
const envBool = z
  .enum(["true", "false"])
  .default("false")
  .transform((x) => x === "true");
const integer = (min: number, max: number, base: number) =>
  z.coerce.number().int().min(min).max(max).default(base);
const nodes = z
  .array(
    z.object({
      name: z.string().min(1),
      url: z.string().regex(/^[A-Za-z0-9.[\]:_-]+:\d{1,5}$/),
      auth: z.string().min(1),
      secure: z.boolean().optional(),
      region: z.string().optional(),
      priority: z.number().finite().optional(),
    }),
  )
  .min(1);
const optionalUrl = (protocol: RegExp) =>
  z.preprocess(
    (v) => (typeof v === "string" && !v.trim() ? undefined : v),
    z.url({ protocol }).optional(),
  );
const optionalText = () =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined),
    z.string().min(1).max(256).optional(),
  );
export function isSpotifyLoopbackUri(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:") return false;
    return u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}
export function spotifyTokenSecret(env: {
  TOKEN_ENCRYPTION_KEY?: string;
  SESSION_SECRET?: string;
  SPOTIFY_CLIENT_SECRET?: string;
  DISCORD_TOKEN: string;
}): string {
  return (
    env.TOKEN_ENCRYPTION_KEY ??
    env.SESSION_SECRET ??
    `${env.DISCORD_TOKEN}:${env.SPOTIFY_CLIENT_SECRET ?? ""}`
  );
}
const schema = z.object({
  DISCORD_TOKEN: z.string().min(20),
  DISCORD_APPLICATION_ID: z.string().regex(/^\d{16,22}$/),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: optionalUrl(/^rediss?$/),
  LAVALINK_NODES: z.string().min(1),
  OWNER_IDS: z.string().default(""),
  DEV_GUILD_ID: z
    .string()
    .regex(/^\d{16,22}$/)
    .optional(),
  DASHBOARD_ENABLED: envBool,
  DASHBOARD_URL: z.url().optional(),
  DISCORD_CLIENT_SECRET: z.string().optional(),
  SESSION_SECRET: z.string().optional(),
  PORT: integer(1, 65535, 8080),
  NODE_ENV: z.enum(["production", "development", "test"]).default("production"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  DEFAULT_LANGUAGE: z.enum(locales as [string, ...string[]]).default("en"),
  DEFAULT_VOLUME: integer(0, 100, 65),
  MAX_VOLUME: integer(1, 100, 100),
  QUEUE_LIMIT: integer(1, 10000, 1000),
  PLAYLIST_LIMIT: integer(1, 2000, 500),
  IDLE_SECONDS: integer(10, 86400, 300),
  MEDIA_DIR: z.string().optional(),
  NODE_MEDIA_DIR: z.string().default("/media"),
  MEDIA_MAX_BYTES: integer(1024, 104857600, 25165824),
  SHARD_ID: integer(0, 65534, 0),
  SHARD_COUNT: integer(1, 65535, 1),
  PREFIX: z.preprocess(
    (v) => (typeof v === "string" && !v.trim() ? undefined : v),
    z
      .string()
      .trim()
      .min(1)
      .max(10)
      .regex(/^\S+$/)
      .refine((v) => !v.startsWith("/") && !v.includes("@"))
      .optional(),
  ),
  PREFIX_MODE: z
    .enum(["true", "false"])
    .default("true")
    .transform((x) => x === "true"),
  SUPPORT_URL: z.url({ protocol: /^https$/ }).optional(),
  METRICS_PORT: integer(1, 65535, 9091),
  METRICS_HOST: z.string().default("127.0.0.1"),
  SEARCH_SOURCES: z.string().default("soundcloud"),
  ALLOW_LAVALINK_HTTP: envBool,
  RETENTION_DAYS: integer(1, 730, 90),
  MUSICBRAINZ_CONTACT: z.string().max(180).optional(),
  SPOTIFY_CLIENT_ID: optionalText(),
  SPOTIFY_CLIENT_SECRET: optionalText(),
  SPOTIFY_REDIRECT_URI: optionalUrl(/^https?$/),
  TOKEN_ENCRYPTION_KEY: optionalText(),
  SPOTIFY_COUNTRY: z.preprocess(
    (v) =>
      typeof v === "string" && v.trim() ? v.trim().toUpperCase() : undefined,
    z
      .string()
      .regex(/^[A-Z]{2}$/)
      .default("IN"),
  ),
  LYRICS_DIRECTORY: z.string().optional(),
  LYRICS_ENDPOINT: z.url({ protocol: /^https$/ }).optional(),
  LYRICS_TOKEN: z.string().optional(),
});
export function configFrom(raw: NodeJS.ProcessEnv) {
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    throw Error(
      "Check environment variables: " +
        parsed.error.issues.map((x) => x.path.join(".")).join(", "),
    );
  const e = parsed.data;
  let input: unknown;
  try {
    input = JSON.parse(e.LAVALINK_NODES);
  } catch {
    throw Error("LAVALINK_NODES must be a JSON array.");
  }
  const n = nodes.safeParse(input);
  if (!n.success || new Set(n.data.map((x) => x.name)).size !== n.data.length) {
    throw Error(
      "Check node names, addresses and authentication in LAVALINK_NODES.",
    );
  }
  if (e.SHARD_ID >= e.SHARD_COUNT || e.DEFAULT_VOLUME > e.MAX_VOLUME) {
    throw Error("Check shard range and default volume.");
  }
  if (e.SHARD_COUNT > 1 && !e.REDIS_URL) {
    throw Error("Multi-shard deployments require REDIS_URL.");
  }
  if (
    e.SPOTIFY_REDIRECT_URI &&
    e.NODE_ENV === "production" &&
    !e.SPOTIFY_REDIRECT_URI.startsWith("https://") &&
    !isSpotifyLoopbackUri(e.SPOTIFY_REDIRECT_URI)
  ) {
    throw Error(
      "SPOTIFY_REDIRECT_URI must use HTTPS or a loopback IP (http://127.0.0.1/... or http://[::1]/...) in production.",
    );
  }
  if (
    e.TOKEN_ENCRYPTION_KEY &&
    e.NODE_ENV === "production" &&
    e.TOKEN_ENCRYPTION_KEY.length < 32
  ) {
    throw Error(
      "TOKEN_ENCRYPTION_KEY must be at least 32 characters in production.",
    );
  }
  if (
    e.DASHBOARD_ENABLED &&
    (!e.DASHBOARD_URL ||
      !e.DISCORD_CLIENT_SECRET ||
      (e.SESSION_SECRET?.length ?? 0) < 32 ||
      (e.NODE_ENV === "production" && !e.DASHBOARD_URL.startsWith("https://")))
  ) {
    throw Error(
      "Dashboard requires DASHBOARD_URL (HTTPS in production), DISCORD_CLIENT_SECRET and SESSION_SECRET (32+ characters).",
    );
  }
  const owners = e.OWNER_IDS.split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (owners.some((x) => !/^\d{16,22}$/.test(x)))
    throw Error("OWNER_IDS must contain Discord IDs.");
  const sources = e.SEARCH_SOURCES.split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (
    !sources.length ||
    !sources.every((x) =>
      [
        "soundcloud",
        "youtube",
        "ytmusic",
        "spotify",
        "deezer",
        "jiosaavn",
      ].includes(x),
    )
  )
    throw Error("Check SEARCH_SOURCES.");
  return {
    ...e,
    nodes: n.data,
    owners,
    defaults: {
      ...defaults,
      language: e.DEFAULT_LANGUAGE,
      defaultVolume: e.DEFAULT_VOLUME,
      maxVolume: e.MAX_VOLUME,
      maxQueue: e.QUEUE_LIMIT,
      maxPlaylist: e.PLAYLIST_LIMIT,
      idleSeconds: e.IDLE_SECONDS,
      searchSources: sources,
      prefix: e.PREFIX ?? defaults.prefix,
      prefixMode: e.PREFIX_MODE,
    },
  };
}
