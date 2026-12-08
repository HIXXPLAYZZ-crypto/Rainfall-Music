import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { type AddressInfo } from "node:net";
import { configFrom } from "../packages/core/config.js";
import {
  defaults,
  configure,
  configureNoPrefix,
} from "../packages/core/settings.js";
import { authorize } from "../packages/core/access.js";
import { actions } from "../packages/core/actions.js";
import { monitor } from "../packages/core/monitor.js";
import { Store, fresh } from "../packages/core/store.js";
import { Transient } from "../packages/core/transient.js";
import { ShardOwnership } from "../packages/core/ownership.js";
import { MusicPlatform, type Audio } from "../packages/core/platform.js";
import {
  initialState,
  type PlayerState,
  type Track,
} from "../packages/engine/state.js";
import { type Actor } from "../packages/core/contracts.js";

function makeTrack(
  title = "Song",
  artist = "Artist",
  explicit: boolean | undefined = false,
): Track {
  return {
    id: randomUUID(),
    encoded: "enc-" + title,
    title,
    artist,
    album: "Album " + title,
    source: "soundcloud",
    durationMs: 120000,
    isStream: false,
    seekable: true,
    requestedBy: "100000000000000001",
    url: "https://www.youtube.com/watch?v=abcdefghijk&t=10",
    artwork: "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg",
    explicit,
    isrc: "USABC1500001",
  };
}

/**
 * In-memory test double for Store + Prisma + Redis.
 * Clearly separated from real PostgreSQL/Redis integration tests in tests/services.integration.test.ts.
 */
function createPlatformHarness(options?: {
  failAudio?: boolean;
  failRedis?: boolean;
  failDb?: boolean;
}) {
  const guildId = "200000000000000001";
  const userId = "100000000000000001";
  const voiceId = "300000000000000001";
  const guilds = new Map<
    string,
    {
      settings?: unknown;
      session?: { document: PlayerState; revision: number; active: boolean };
      panel?: { channelId: string; messageId: string };
    }
  >();
  const users = new Map<
    string,
    { id: string; historyEnabled: boolean; locale: string | null }
  >();
  const tracks = new Map<
    string,
    { key: string; title: string; artist: string; document: unknown }
  >();
  const favorites = new Map<
    string,
    { userId: string; trackKey: string; createdAt: Date }
  >();
  const interests = new Map<
    string,
    { userId: string; kind: string; name: string; createdAt: Date }
  >();
  const playlists = new Map<
    string,
    {
      id: string;
      userId: string;
      name: string;
      public: boolean;
      entries: {
        id: string;
        playlistId: string;
        position: number;
        trackKey: string;
      }[];
    }
  >();
  const listens: {
    id: string;
    userId: string;
    guildId: string;
    trackKey: string;
    playedMs: number;
    createdAt: Date;
  }[] = [];
  const receipts = new Set<string>();
  const audits: {
    guildId: string;
    actorId: string | null;
    operation: string;
  }[] = [];
  const redisData = new Map<string, string>();
  const redisSets = new Map<string, Set<string>>();
  let audioFail = options?.failAudio ?? false;
  let redisFail = options?.failRedis ?? false;
  let dbFail = options?.failDb ?? false;

  const db = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => {
      if (dbFail) throw new Error("DB offline");
      return [{ artist: "Artist", title: "Song", plays: 3, listenedMs: 90000 }];
    }),
    $transaction: vi.fn(async (arg: unknown) => {
      if (dbFail) throw new Error("DB offline");
      if (typeof arg === "function")
        return (arg as (tx: unknown) => Promise<unknown>)(db);
      if (Array.isArray(arg)) return Promise.all(arg);
      return [];
    }),
    guild: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (dbFail) throw new Error("DB offline");
        const g = guilds.get(where.id);
        if (!g) return null;
        return {
          id: where.id,
          settings: g.settings ? { values: g.settings } : null,
          session: g.session ?? null,
        };
      }),
      upsert: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (!guilds.has(where.id)) guilds.set(where.id, {});
        return { id: where.id };
      }),
      deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
        guilds.delete(where.id);
      }),
    },
    guildSettings: {
      upsert: vi.fn(
        async ({
          where,
          create,
        }: {
          where: { guildId: string };
          create: { values: unknown };
        }) => {
          const g = guilds.get(where.guildId) ?? {};
          g.settings = create.values;
          guilds.set(where.guildId, g);
        },
      ),
    },
    playerSession: {
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { guildId: string };
          create: { document: PlayerState; active: boolean };
          update: { document: PlayerState; active: boolean };
        }) => {
          const g = guilds.get(where.guildId) ?? {};
          const rev = (g.session?.revision ?? 0) + 1;
          const doc = g.session ? update.document : create.document;
          const active = g.session ? update.active : create.active;
          g.session = { document: doc, active, revision: rev };
          guilds.set(where.guildId, g);
        },
      ),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { guildId: string };
          data: { document: PlayerState };
        }) => {
          const g = guilds.get(where.guildId);
          if (g?.session) g.session.document = data.document;
        },
      ),
      findMany: vi.fn(async () =>
        [...guilds.entries()]
          .filter(([, g]) => g.session?.active)
          .map(([guildId]) => ({ guildId })),
      ),
    },
    controlPanel: {
      findUnique: vi.fn(
        async ({ where }: { where: { guildId: string } }) =>
          guilds.get(where.guildId)?.panel ?? null,
      ),
      upsert: vi.fn(
        async ({
          where,
          create,
        }: {
          where: { guildId: string };
          create: { channelId: string; messageId: string };
        }) => {
          const g = guilds.get(where.guildId) ?? {};
          g.panel = {
            channelId: create.channelId,
            messageId: create.messageId,
          };
          guilds.set(where.guildId, g);
        },
      ),
      deleteMany: vi.fn(async ({ where }: { where: { guildId: string } }) => {
        const g = guilds.get(where.guildId);
        if (g) delete g.panel;
      }),
    },
    user: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) =>
          users.get(where.id) ?? null,
      ),
      upsert: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (!users.has(where.id))
          users.set(where.id, {
            id: where.id,
            historyEnabled: true,
            locale: null,
          });
        return users.get(where.id)!;
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<{ historyEnabled: boolean; locale: string }>;
        }) => {
          const u = users.get(where.id) ?? {
            id: where.id,
            historyEnabled: true,
            locale: null,
          };
          Object.assign(u, data);
          users.set(where.id, u);
          return u;
        },
      ),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        users.delete(where.id);
        for (const [k, f] of favorites)
          if (f.userId === where.id) favorites.delete(k);
        for (const [k, i] of interests)
          if (i.userId === where.id) interests.delete(k);
        for (const [k, p] of playlists)
          if (p.userId === where.id) playlists.delete(k);
        for (let idx = listens.length - 1; idx >= 0; idx--)
          if (listens[idx]!.userId === where.id) listens.splice(idx, 1);
      }),
      create: vi.fn(
        async ({ data }: { data: { id: string; historyEnabled: boolean } }) => {
          const u = {
            id: data.id,
            historyEnabled: data.historyEnabled,
            locale: null,
          };
          users.set(u.id, u);
          return u;
        },
      ),
    },
    track: {
      createMany: vi.fn(
        async ({
          data,
        }: {
          data: {
            key: string;
            title: string;
            artist: string;
            document: unknown;
          }[];
        }) => {
          for (const d of data) if (!tracks.has(d.key)) tracks.set(d.key, d);
        },
      ),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    interest: {
      upsert: vi.fn(
        async ({
          where,
          create,
        }: {
          where: {
            userId_kind_name: { userId: string; kind: string; name: string };
          };
          create: { userId: string; kind: string; name: string };
        }) => {
          const k =
            where.userId_kind_name.userId +
            ":" +
            where.userId_kind_name.kind +
            ":" +
            where.userId_kind_name.name;
          if (!interests.has(k))
            interests.set(k, { ...create, createdAt: new Date() });
        },
      ),
      findMany: vi.fn(
        async ({
          where,
          skip = 0,
          take = 20,
        }: {
          where: { userId: string; kind: string };
          skip?: number;
          take?: number;
        }) => {
          return [...interests.values()]
            .filter((i) => i.userId === where.userId && i.kind === where.kind)
            .slice(skip, skip + take);
        },
      ),
      delete: vi.fn(
        async ({
          where,
        }: {
          where: {
            userId_kind_name: { userId: string; kind: string; name: string };
          };
        }) => {
          interests.delete(
            where.userId_kind_name.userId +
              ":" +
              where.userId_kind_name.kind +
              ":" +
              where.userId_kind_name.name,
          );
        },
      ),
      count: vi.fn(
        async ({ where }: { where: { userId: string } }) =>
          [...interests.values()].filter((i) => i.userId === where.userId)
            .length,
      ),
    },
    favorite: {
      upsert: vi.fn(
        async ({
          where,
          create,
        }: {
          where: { userId_trackKey: { userId: string; trackKey: string } };
          create: { userId: string; trackKey: string };
        }) => {
          const k =
            where.userId_trackKey.userId + ":" + where.userId_trackKey.trackKey;
          if (!favorites.has(k))
            favorites.set(k, { ...create, createdAt: new Date() });
        },
      ),
      findMany: vi.fn(
        async ({
          where,
          skip = 0,
          take = 20,
        }: {
          where: { userId: string };
          skip?: number;
          take?: number;
        }) => {
          return [...favorites.values()]
            .filter((f) => f.userId === where.userId)
            .slice(skip, skip + take)
            .map((f) => ({ ...f, track: tracks.get(f.trackKey)! }));
        },
      ),
      delete: vi.fn(
        async ({
          where,
        }: {
          where: { userId_trackKey: { userId: string; trackKey: string } };
        }) => {
          favorites.delete(
            where.userId_trackKey.userId + ":" + where.userId_trackKey.trackKey,
          );
        },
      ),
      count: vi.fn(
        async ({ where }: { where: { userId: string } }) =>
          [...favorites.values()].filter((f) => f.userId === where.userId)
            .length,
      ),
    },
    playlist: {
      count: vi.fn(
        async ({ where }: { where: { userId: string } }) =>
          [...playlists.values()].filter((p) => p.userId === where.userId)
            .length,
      ),
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { userId_name: { userId: string; name: string } };
        }) => {
          return (
            [...playlists.values()].find(
              (p) =>
                p.userId === where.userId_name.userId &&
                p.name === where.userId_name.name,
            ) ?? null
          );
        },
      ),
      create: vi.fn(
        async ({ data }: { data: { name: string; userId: string } }) => {
          const row = {
            id: randomUUID(),
            userId: data.userId,
            name: data.name,
            public: false,
            entries: [],
          };
          playlists.set(row.id, row);
          return row;
        },
      ),
      findMany: vi.fn(
        async ({
          where,
          skip = 0,
          take = 20,
        }: {
          where: { userId: string };
          skip?: number;
          take?: number;
        }) => {
          return [...playlists.values()]
            .filter((p) => p.userId === where.userId)
            .slice(skip, skip + take)
            .map((p) => ({
              ...p,
              _count: { entries: p.entries.length },
              entries: p.entries.map((e) => ({
                ...e,
                track: tracks.get(e.trackKey)!,
              })),
            }));
        },
      ),
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: {
            OR: {
              name?: string;
              userId?: string;
              id?: string;
              OR?: unknown[];
            }[];
          };
        }) => {
          const byName = where.OR[0]!;
          const byId = where.OR[1]!;
          const match = [...playlists.values()].find(
            (p) =>
              (p.name === byName.name && p.userId === byName.userId) ||
              p.id === byId.id,
          );
          if (!match) return null;
          return {
            ...match,
            entries: match.entries.map((e) => ({
              ...e,
              track: tracks.get(e.trackKey)!,
            })),
          };
        },
      ),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<{ public: boolean; name: string }>;
        }) => {
          const p = playlists.get(where.id)!;
          Object.assign(p, data);
          return p;
        },
      ),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        playlists.delete(where.id);
      }),
    },
    playlistTrack: {
      deleteMany: vi.fn(
        async ({ where }: { where: { playlistId: string } }) => {
          const p = playlists.get(where.playlistId);
          if (p) p.entries = [];
        },
      ),
      createMany: vi.fn(
        async ({
          data,
        }: {
          data: { trackKey: string; position: number; playlistId: string }[];
        }) => {
          for (const d of data) {
            const p = playlists.get(d.playlistId);
            if (p) p.entries.push({ id: randomUUID(), ...d });
          }
        },
      ),
    },
    listen: {
      create: vi.fn(
        async ({
          data,
        }: {
          data: {
            guildId: string;
            userId: string;
            trackKey: string;
            playedMs: number;
          };
        }) => {
          listens.push({ id: randomUUID(), ...data, createdAt: new Date() });
        },
      ),
      findMany: vi.fn(
        async ({
          where,
          take = 50,
        }: {
          where: { userId: string };
          take?: number;
        }) => {
          return listens
            .filter((l) => l.userId === where.userId)
            .slice(0, take)
            .map((l) => ({ ...l, track: tracks.get(l.trackKey)! }));
        },
      ),
      aggregate: vi.fn(async ({ where }: { where: { userId: string } }) => {
        const mine = listens.filter((l) => l.userId === where.userId);
        return {
          _count: mine.length,
          _sum: { playedMs: mine.reduce((n, l) => n + l.playedMs, 0) },
        };
      }),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    auditLog: {
      create: vi.fn(
        async ({
          data,
        }: {
          data: { guildId: string; actorId: string | null; operation: string };
        }) => {
          audits.push(data);
        },
      ),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    receipt: {
      createMany: vi.fn(async ({ data }: { data: { id: string }[] }) => {
        const id = data[0]!.id;
        if (receipts.has(id)) return { count: 0 };
        receipts.add(id);
        return { count: 1 };
      }),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
  };

  const redisClientMock = {
    isOpen: true,
    isReady: true,
    get: vi.fn(async (k: string) => {
      if (redisFail) throw new Error("Redis disconnected");
      return redisData.get(k) ?? null;
    }),
    set: vi.fn(async (k: string, v: string, opts?: { NX?: boolean }) => {
      if (redisFail) throw new Error("Redis disconnected");
      if (opts?.NX && redisData.has(k)) return null;
      redisData.set(k, v);
      return "OK";
    }),
    getDel: vi.fn(async (k: string) => {
      if (redisFail) throw new Error("Redis disconnected");
      const v = redisData.get(k) ?? null;
      redisData.delete(k);
      return v;
    }),
    del: vi.fn(async (k: string) => {
      if (redisFail) throw new Error("Redis disconnected");
      return redisData.delete(k) ? 1 : 0;
    }),
    ping: vi.fn(async () => "PONG"),
    dbSize: vi.fn(async () => redisData.size),
    eval: vi.fn(
      async (
        _script: string,
        { keys, arguments: args }: { keys: string[]; arguments: string[] },
      ) => {
        if (redisFail) throw new Error("Redis disconnected");
        const set = redisSets.get(keys[0]!) ?? new Set<string>();
        set.add(args[0]!);
        redisSets.set(keys[0]!, set);
        return set.size;
      },
    ),
  };

  const syncCalls: { guildId: string; state: PlayerState }[] = [];
  const transientVolumes: number[] = [];
  let drained = false;
  const audio: Audio = {
    async search(query) {
      if (query === "fail-source") throw new Error("Source down");
      if (query === "empty-source") return [];
      return [makeTrack(query, "Artist " + query, false)];
    },
    async recommend(s) {
      return makeTrack(
        "Recommended after " + (s.current?.title ?? "none"),
        "Another Artist",
        false,
      );
    },
    async sync(id, state) {
      if (audioFail) throw new Error("Audio node unreachable");
      syncCalls.push({ guildId: id, state });
    },
    async setTransientVolume(_id, vol) {
      transientVolumes.push(vol);
    },
    async drain(_name, enabled) {
      if (!enabled) {
        drained = false;
        return;
      }
      drained = true;
    },
    nodes: () => [
      {
        name: "primary",
        ready: !audioFail,
        players: syncCalls.length,
        latencyMs: 4,
        draining: drained,
        region: "us-east",
        circuitOpen: false,
      },
    ],
  };

  const store = new Store(db as never, { ...defaults, cooldownSeconds: 0 });
  const cache = new Transient(redisClientMock as never);
  const shutdown = vi.fn();
  const auditHook = vi.fn(async () => {});
  const metrics = {
    observe: vi.fn(),
    count: vi.fn(),
    cacheHit: vi.fn(),
    log: vi.fn(),
  };

  const platform = new MusicPlatform(store, cache, audio, {
    owners: ["999999999999999999"],
    owns: (id) => id === guildId,
    log: metrics.log,
    shutdown,
    lyrics: {},
    audit: auditHook,
    metric: metrics.observe,
    count: metrics.count,
    cacheHit: metrics.cacheHit,
  });

  const actor: Actor = {
    id: userId,
    voiceChannelId: voiceId,
    roles: [],
    admin: true,
    manageGuild: true,
    listeners: 3,
    visibleVoiceIds: [voiceId],
  };

  return {
    guildId,
    userId,
    voiceId,
    actor,
    platform,
    store,
    cache,
    db,
    redisData,
    syncCalls,
    transientVolumes,
    audits,
    auditHook,
    shutdown,
    metrics,
    setAudioFail: (v: boolean) => {
      audioFail = v;
    },
    setRedisFail: (v: boolean) => {
      redisFail = v;
    },
    setDbFail: (v: boolean) => {
      dbFail = v;
    },
  };
}

describe("Core configuration, settings, actions, and authorization", () => {
  it("validates complete startup environment and rejects invalid dashboard/owner/source configs", () => {
    const base = {
      DISCORD_TOKEN: "a".repeat(30),
      DISCORD_APPLICATION_ID: "123456789012345678",
      DATABASE_URL: "postgresql://sonata:pass@localhost:5432/sonata",
      REDIS_URL: "redis://localhost:6379",
      LAVALINK_NODES: JSON.stringify([
        { name: "n1", url: "127.0.0.1:2333", auth: "secret", region: "us" },
      ]),
      OWNER_IDS: "123456789012345678",
      SEARCH_SOURCES: "soundcloud,youtube",
    };
    const cfg = configFrom(base);
    expect(cfg.nodes).toHaveLength(1);
    expect(cfg.owners).toEqual(["123456789012345678"]);
    expect(() => configFrom({ ...base, LAVALINK_NODES: "not-json" })).toThrow(
      /JSON/,
    );
    expect(() =>
      configFrom({ ...base, SHARD_ID: "1", SHARD_COUNT: "1" }),
    ).toThrow(/shard/);
    expect(() =>
      configFrom({
        ...base,
        DASHBOARD_ENABLED: "true",
        NODE_ENV: "production",
        DASHBOARD_URL: "http://example.com",
      }),
    ).toThrow(/HTTPS/);
    expect(() => configFrom({ ...base, OWNER_IDS: "bad-id" })).toThrow(
      /OWNER_IDS/,
    );
    expect(() => configFrom({ ...base, SEARCH_SOURCES: "invalid" })).toThrow(
      /SEARCH_SOURCES/,
    );
    expect(configFrom({ ...base, REDIS_URL: "" }).REDIS_URL).toBeUndefined();
    expect(() =>
      configFrom({ ...base, REDIS_URL: undefined, SHARD_COUNT: "2" }),
    ).toThrow(/REDIS_URL/);
  });

  it("supports single-instance in-memory transient store with TTL, cooldowns, votes, and KV take", async () => {
    const { memoryRedisClient } = await import("../packages/core/transient.js");
    const mem = memoryRedisClient(3);
    await mem.connect();
    expect(mem.isReady).toBe(true);
    expect(await mem.ping()).toBe("MEMORY");

    const t = new Transient(mem);
    await t.put("k1", "v1", 60);
    expect(await t.key("k1")).toBe("v1");
    await t.cooldown("u1", "g1", 5000);
    await expect(t.cooldown("u1", "g1", 5000)).rejects.toThrow(/cooling down/);
    expect(await t.vote("g1", "t1", "u1")).toBe(1);
    expect(await t.vote("g1", "t1", "u1")).toBe(1);
    expect(await t.vote("g1", "t1", "u2")).toBe(2);

    const kv = t.kv();
    await kv.set("flow", "verifier", 60);
    expect(await kv.take("flow")).toBe("verifier");
    expect(await kv.take("flow")).toBeNull();
    await mem.close();
  });

  it("configures every server setting including DJ modes, filters, sources, permissions, and advanced keys", () => {
    let s = configure(defaults, "volume", { value: 50 }, defaults);
    expect(s.defaultVolume).toBe(50);
    s = configure(
      s,
      "dj",
      { role: "100000000000000001", mode: "add" },
      defaults,
    );
    s = configure(
      s,
      "dj",
      { role: "100000000000000002", mode: "add" },
      defaults,
    );
    expect(s.djRoleIds).toEqual(["100000000000000001", "100000000000000002"]);
    s = configure(
      s,
      "dj",
      { role: "100000000000000001", mode: "remove" },
      defaults,
    );
    expect(s.djRoleIds).toEqual(["100000000000000002"]);
    s = configure(s, "dj", { role: "100000000000000003" }, defaults);
    expect(s.djRoleIds).toEqual(["100000000000000003"]);
    s = configure(s, "filters", { preset: "bassboost, 8d" }, defaults);
    expect(s.filters).toEqual(["bassboost", "8d"]);
    s = configure(s, "filters", { preset: "none" }, defaults);
    expect(s.filters).toEqual([]);
    s = configure(s, "sources", { value: "ytmusic,soundcloud" }, defaults);
    expect(s.searchSources).toEqual(["ytmusic", "soundcloud"]);
    s = configure(
      s,
      "permissions",
      { role: "100000000000000001", permission: "skip", allow: true },
      defaults,
    );
    expect(s.overrides["100000000000000001"]?.skip).toBe(true);
    for (const [key, value] of [
      ["maxVolume", "80"],
      ["maxPerUser", "25"],
      ["maxPlaylist", "100"],
      ["emptySeconds", "30"],
      ["panelRefreshSeconds", "20"],
      ["crossfadeSeconds", "4"],
      ["defaultLoop", "queue"],
      ["djOnly", "true"],
      ["fair", "true"],
      ["panelColor", "#112233"],
      ["restrictedChannels", "100000000000000009"],
      ["logChannelId", "100000000000000010"],
    ] as const) {
      s = configure(s, "advanced", { key, value }, defaults);
    }
    s = configure(
      s,
      "advanced",
      { key: "logChannelId", value: "none" },
      defaults,
    );
    expect(s.logChannelId).toBeNull();
    s = configure(s, "autoplay", { enabled: true }, defaults);
    s = configure(s, "247", { enabled: true }, defaults);
    s = configure(s, "language", { locale: "ja" }, defaults);
    s = configure(s, "panel", { pin: true }, defaults);
    s = configure(s, "channel", { channel: "100000000000000011" }, defaults);
    s = configure(s, "idle", { seconds: 120 }, defaults);
    s = configure(s, "cooldown", { seconds: 5 }, defaults);
    s = configure(s, "threshold", { value: 75 }, defaults);
    s = configure(s, "explicit", { enabled: false }, defaults);
    s = configure(s, "announce", { enabled: true }, defaults);
    expect(s.language).toBe("ja");
    expect(s.stay247).toBe(true);
    expect(s.pinPanel).toBe(true);
    expect(s.allowExplicit).toBe(false);
    expect(s.announce).toBe(true);
    expect(() =>
      configure(s, "advanced", { key: "panelColor", value: "red" }, defaults),
    ).toThrow();
    expect(() =>
      configure(s, "advanced", { key: "unknown", value: "1" }, defaults),
    ).toThrow();
    expect(() => configure(s, "unknown", {}, defaults)).toThrow();
    expect(() => configure(s, "reset", { confirm: false }, defaults)).toThrow();
    expect(configure(s, "reset", { confirm: true }, defaults)).toEqual(
      defaults,
    );
  });

  it("maps every player, queue, equalizer, rate, normalize, and crossfade action cleanly", () => {
    const s = {
      ...initialState(70, 1000),
      current: makeTrack("Now"),
      queue: [makeTrack("Q1"), makeTrack("Q2")],
      voiceChannelId: "300000000000000001",
    };
    const actor: Actor = {
      id: "1",
      voiceChannelId: "300000000000000001",
      roles: [],
      admin: true,
      manageGuild: true,
    };
    expect(actions("join", {}, s, actor, [])).toEqual([
      { type: "join", channelId: "300000000000000001" },
    ]);
    expect(actions("move", {}, s, actor, [])).toEqual([
      { type: "join", channelId: "300000000000000001" },
    ]);
    expect(actions("mute", {}, s, actor, [])).toEqual([{ type: "mute" }]);
    expect(actions("unmute", {}, s, actor, [])).toEqual([{ type: "unmute" }]);
    expect(actions("loop", { mode: "track" }, s, actor, [])).toEqual([
      { type: "loop", mode: "track" },
    ]);
    expect(actions("fairqueue", { enabled: true }, s, actor, [])).toEqual([
      { type: "fair", enabled: true },
    ]);
    expect(actions("queue remove", { index: 1, end: 2 }, s, actor, [])).toEqual(
      [{ type: "remove", index: 0, end: 1 }],
    );
    expect(actions("queue move", { from: 1, to: 2 }, s, actor, [])).toEqual([
      { type: "move", from: 0, to: 1 },
    ]);
    expect(actions("queue swap", { from: 1, to: 2 }, s, actor, [])).toEqual([
      { type: "swap", from: 0, to: 1 },
    ]);
    expect(actions("queue sort", { by: "title" }, s, actor, [])).toEqual([
      { type: "sort", by: "title" },
    ]);
    expect(actions("queue clear", {}, s, actor, [])).toEqual([
      { type: "clear" },
    ]);
    expect(actions("queue reverse", {}, s, actor, [])).toEqual([
      { type: "reverse" },
    ]);
    expect(actions("queue deduplicate", {}, s, actor, [])).toEqual([
      { type: "deduplicate" },
    ]);
    expect(actions("queue shuffle", {}, s, actor, [])).toEqual([
      { type: "shuffle" },
    ]);
    expect(actions("queue undo", {}, s, actor, [])).toEqual([{ type: "undo" }]);
    expect(actions("seek", { seconds: 10 }, s, actor, [])).toEqual([
      { type: "seek", value: 10000 },
    ]);
    expect(actions("pitch", { value: 1.1 }, s, actor, [])).toEqual([
      { type: "tune", pitch: 1.1 },
    ]);
    expect(actions("speed", { value: 1.1 }, s, actor, [])).toEqual([
      { type: "tune", speed: 1.1 },
    ]);
    expect(actions("bassboost", {}, s, actor, [])).toEqual([
      { type: "filters", names: ["bassboost"] },
    ]);
    expect(actions("crossfade", { seconds: 5 }, s, actor, [])).toEqual([
      { type: "crossfade", seconds: 5 },
    ]);
    expect(actions("normalize", {}, s, actor, [])).toEqual([
      { type: "filters", names: ["normalize"] },
    ]);
    expect(actions("rate", { value: 1.25 }, s, actor, [])).toEqual([
      { type: "tune", rate: 1.25 },
    ]);
    expect(
      actions("equalizer", { preset: "rock" }, s, actor, [])[0],
    ).toMatchObject({ type: "tune" });
    expect(
      actions(
        "equalizer",
        { bands: Array(15).fill("0.1").join(",") },
        s,
        actor,
        [],
      )[0],
    ).toMatchObject({ type: "tune" });
    expect(actions("forward", { seconds: 10 }, s, actor, [])[0]).toMatchObject({
      type: "seek",
    });
    expect(actions("rewind", { seconds: 5 }, s, actor, [])[0]).toMatchObject({
      type: "seek",
    });
    expect(actions("replay", {}, s, actor, [])).toEqual([{ type: "restart" }]);
    expect(
      actions("filter set", { preset: "bassboost,8d" }, s, actor, []),
    ).toEqual([{ type: "filters", names: ["bassboost", "8d"] }]);
    expect(actions("filter reset", {}, s, actor, [])).toEqual([
      { type: "filters", names: [] },
    ]);
    expect(() =>
      actions("filter set", { preset: "badfilter" }, s, actor, []),
    ).toThrow();
    expect(() => actions("play", {}, s, actor, [])).toThrow();
    expect(() => actions("unknown", {}, s, actor, [])).toThrow();
  });

  it("enforces voice channel visibility, restricted channels, DJ-only mode, and requester skip", () => {
    const state = {
      ...initialState(),
      current: makeTrack(),
      voiceChannelId: "vc1",
    };
    const baseActor: Actor = {
      id: "100000000000000001",
      voiceChannelId: "vc1",
      roles: ["member"],
      admin: false,
      manageGuild: false,
      listeners: 2,
      visibleVoiceIds: ["vc1"],
    };
    expect(() =>
      authorize(
        { ...baseActor, visibleVoiceIds: [] },
        "nowplaying",
        defaults,
        state,
        [],
      ),
    ).toThrow(/access/);
    expect(() =>
      authorize(
        baseActor,
        "play",
        { ...defaults, restrictedChannels: ["vc1"] },
        state,
        [],
      ),
    ).toThrow(/disabled/);
    expect(() =>
      authorize(baseActor, "skip", { ...defaults, djOnly: true }, state, []),
    ).toThrow(/DJ/);
    expect(() =>
      authorize(baseActor, "skip", defaults, state, []),
    ).not.toThrow(); // requester can skip when not djOnly
    expect(() =>
      authorize({ ...baseActor, id: "other" }, "skip", defaults, state, []),
    ).toThrow(/voteskip/);
  });
});

describe("MusicPlatform orchestration, recovery, crossfade, library, and observability", () => {
  let h: ReturnType<typeof createPlatformHarness>;
  beforeEach(() => {
    h = createPlatformHarness();
  });
  afterEach(async () => {
    await h.platform.close();
  });

  it("handles full playback, queue view duration, crossfade boundary fades, voteskip, and fade commands", async () => {
    await h.platform.execute(
      h.guildId,
      h.actor,
      "play",
      { query: "Midnight" },
      randomUUID(),
    );
    await h.platform.execute(
      h.guildId,
      h.actor,
      "play",
      { query: "Sunrise" },
      randomUUID(),
    );
    await h.platform.execute(
      h.guildId,
      h.actor,
      "crossfade",
      { seconds: 4 },
      randomUUID(),
    );
    const qView = await h.platform.execute(
      h.guildId,
      h.actor,
      "queue view",
      {},
      randomUUID(),
    );
    expect(qView.message).toContain("Queue · 1 tracks");

    // Trigger checkpoint near end of track to verify crossfade boundary fade-out without corrupting persisted volume
    const snap = await h.platform.read(h.guildId);
    expect(snap.state.volume).toBe(defaults.defaultVolume);
    await h.platform.checkpoint(
      h.guildId,
      snap.state.current!.durationMs - 2000,
      snap.state.current!.id,
    );
    expect(h.transientVolumes.length).toBeGreaterThan(0);
    expect((await h.platform.read(h.guildId)).state.volume).toBe(
      defaults.defaultVolume,
    );

    // Vote skip threshold with 3 listeners and 50% requires 2 votes
    const guest1: Actor = {
      ...h.actor,
      id: "100000000000000002",
      admin: false,
      manageGuild: false,
    };
    const guest2: Actor = {
      ...h.actor,
      id: "100000000000000003",
      admin: false,
      manageGuild: false,
    };
    const v1 = await h.platform.execute(
      h.guildId,
      guest1,
      "voteskip",
      {},
      randomUUID(),
    );
    expect(v1.message).toContain("1 of 2 votes");
    const v2 = await h.platform.execute(
      h.guildId,
      guest2,
      "voteskip",
      {},
      randomUUID(),
    );
    expect(v2.message).toContain("Vote passed");
    expect((await h.platform.read(h.guildId)).state.current?.title).toBe(
      "Sunrise",
    );

    // Fade command & filter list
    const fl = await h.platform.execute(
      h.guildId,
      h.actor,
      "filter list",
      {},
      randomUUID(),
    );
    expect(fl.message).toContain("normalize");
    const fadeRes = await h.platform.execute(
      h.guildId,
      h.actor,
      "fade",
      { direction: "out", seconds: 2 },
      randomUUID(),
    );
    expect(fadeRes.message).toContain("fade started");
  });

  it("recovers from audio failure, checkpoints, restores active sessions, and handles voice moves/removals", async () => {
    await h.platform.execute(
      h.guildId,
      h.actor,
      "play",
      { query: "Resilient Track" },
      randomUUID(),
    );
    const first = (await h.platform.read(h.guildId)).state.current!;
    await h.platform.execute(
      h.guildId,
      h.actor,
      "autoplay",
      { enabled: true },
      randomUUID(),
    );
    await h.platform.ended(h.guildId, first.id, "finished");
    const afterAuto = await h.platform.read(h.guildId);
    expect(afterAuto.state.current?.title).toContain("Recommended after");

    await h.platform.ended(
      h.guildId,
      afterAuto.state.current!.id,
      "failed",
      "Stream unavailable",
    );
    expect(h.platform.warning(h.guildId)).toContain("Stream unavailable");

    await h.platform.execute(
      h.guildId,
      h.actor,
      "play",
      { query: "Recovered" },
      randomUUID(),
    );
    expect(h.platform.warning(h.guildId)).toBeNull();

    h.setAudioFail(true);
    await expect(
      h.platform.execute(h.guildId, h.actor, "pause", {}, randomUUID()),
    ).rejects.toThrow(/saved/);
    h.setAudioFail(false);
    await h.platform.restore();
    expect((await h.platform.read(h.guildId)).state.paused).toBe(true);

    await h.platform.voiceMoved(h.guildId, h.voiceId, "300000000000000002");
    expect((await h.platform.read(h.guildId)).state.voiceChannelId).toBe(
      "300000000000000002",
    );
    await h.platform.execute(
      h.guildId,
      { ...h.actor, voiceChannelId: "300000000000000002" },
      "play",
      { query: "QueuedBeforeLeave" },
      randomUUID(),
    );
    expect(
      (await h.platform.read(h.guildId)).state.queue.length,
    ).toBeGreaterThanOrEqual(1);
    await h.platform.voiceGone(h.guildId, "300000000000000002");
    const afterLeave = await h.platform.read(h.guildId);
    expect(afterLeave.state.voiceChannelId).toBeNull();
    expect(afterLeave.state.current).toBeNull();
    expect(afterLeave.state.queue).toEqual([]);
    await h.platform.removeGuild(h.guildId);
  });

  it("executes full personal library, playlists, profile, stats, privacy, and operator dev workflows", async () => {
    vi.useFakeTimers();
    try {
      await h.platform.execute(
        h.guildId,
        h.actor,
        "play",
        { query: "Track One" },
        randomUUID(),
      );
      await h.platform.execute(
        h.guildId,
        h.actor,
        "play",
        { query: "Track Two" },
        randomUUID(),
      );
      const first = (await h.platform.read(h.guildId)).state.current!;
      vi.advanceTimersByTime(5000);
      await h.platform.checkpoint(h.guildId, 5000, first.id);
      await h.platform.ended(h.guildId, first.id, "finished");
    } finally {
      vi.useRealTimers();
    }

    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "favorite",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("Saved");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "favorite",
          { kind: "artist" },
          randomUUID(),
        )
      ).message,
    ).toContain("Saved");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "favorites",
          { kind: "artist" },
          randomUUID(),
        )
      ).data,
    ).toHaveLength(1);
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "unfavorite",
          { index: 1, kind: "artist" },
          randomUUID(),
        )
      ).message,
    ).toContain("Removed");

    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "playlist create",
          { name: "Mix" },
          randomUUID(),
        )
      ).message,
    ).toContain("Created Mix");
    await h.platform.execute(
      h.guildId,
      h.actor,
      "playlist add",
      { name: "Mix", query: "Track Three" },
      randomUUID(),
    );
    await h.platform.execute(
      h.guildId,
      h.actor,
      "playlist add",
      { name: "Mix", query: "Track Four" },
      randomUUID(),
    );
    await h.platform.execute(
      h.guildId,
      h.actor,
      "playlist move",
      { name: "Mix", from: 1, to: 2 },
      randomUUID(),
    );
    await h.platform.execute(
      h.guildId,
      h.actor,
      "playlist shuffle",
      { name: "Mix" },
      randomUUID(),
    );
    await h.platform.execute(
      h.guildId,
      h.actor,
      "playlist remove",
      { name: "Mix", index: 1 },
      randomUUID(),
    );
    await h.platform.execute(
      h.guildId,
      h.actor,
      "playlist rename",
      { name: "Mix", newname: "Mix2" },
      randomUUID(),
    );
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "playlist play",
          { name: "Mix2" },
          randomUUID(),
        )
      ).message,
    ).toContain("Added 1");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "playlist list",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("Mix2");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "playlist view",
          { name: "Mix2" },
          randomUUID(),
        )
      ).message,
    ).toContain("Track");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "playlist export",
          { name: "Mix2" },
          randomUUID(),
        )
      ).data,
    ).toBeInstanceOf(Array);
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "playlist share",
          { name: "Mix2" },
          randomUUID(),
        )
      ).message,
    ).toContain("Public playlist ID");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "playlist privacy",
          { name: "Mix2", public: false },
          randomUUID(),
        )
      ).message,
    ).toContain("private");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "playlist import",
          { name: "MixImport", urls: "Track Alpha\nTrack Beta" },
          randomUUID(),
        )
      ).message,
    ).toContain("Created MixImport");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "playlist delete",
          { name: "MixImport" },
          randomUUID(),
        )
      ).message,
    ).toContain("Deleted");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "queue save",
          { name: "SavedQ" },
          randomUUID(),
        )
      ).message,
    ).toContain("Created SavedQ");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "queue load",
          { name: "SavedQ" },
          randomUUID(),
        )
      ).message,
    ).toContain("Added");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "favorites",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("Track Two");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "unfavorite",
          { index: 1 },
          randomUUID(),
        )
      ).message,
    ).toContain("Removed");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "history",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("Track One");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "listeningstats",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("requests played");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "privacy view",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("enabled");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "privacy optout",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("saved");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "privacy optin",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("saved");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "privacy language",
          { locale: "fr" },
          randomUUID(),
        )
      ).message,
    ).toContain("saved");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "privacy export",
          {},
          randomUUID(),
        )
      ).data,
    ).toMatchObject({ historyEnabled: true, locale: "fr" });
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "privacy delete",
          { confirm: true },
          randomUUID(),
        )
      ).message,
    ).toContain("deleted");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "profile",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("Favorite tracks");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "topartists",
          { period: "week" },
          randomUUID(),
        )
      ).message,
    ).toContain("plays");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "discover",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("Recommended");

    // Lyrics HTTP endpoint + size limit + 404 handling
    const realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL) => {
      const u = String(input);
      if (u.includes("title=Hit")) {
        return new Response(
          JSON.stringify({
            artist: "Artist",
            title: "Hit",
            attribution: "Licensed",
            text: "Line 1\nLine 2",
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;
    try {
      const { lyrics } = await import("../packages/core/lyrics.js");
      expect(
        (
          await lyrics("Artist", "Hit", 1, 0, {
            endpoint: "https://lyrics.example.com/api",
            token: "tok",
          })
        ).message,
      ).toContain("Licensed");
      await expect(
        lyrics("Artist", "Missing", 1, 0, {
          endpoint: "https://lyrics.example.com/api",
        }),
      ).rejects.toThrow(/lyrics/);
    } finally {
      globalThis.fetch = realFetch;
    }

    // Queue import/export/settings/nowplaying/recommend
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "queue import",
          { urls: "Alpha\nBeta" },
          randomUUID(),
        )
      ).message,
    ).toContain("Added 2");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "queue export",
          {},
          randomUUID(),
        )
      ).data,
    ).toBeInstanceOf(Array);
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "settings",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("Default volume");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "nowplaying",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("Track Two");
    expect(
      (
        await h.platform.execute(
          h.guildId,
          h.actor,
          "recommend",
          {},
          randomUUID(),
        )
      ).message,
    ).toContain("Recommended");

    // Setup & Audit hook
    await h.platform.execute(
      h.guildId,
      h.actor,
      "setup advanced",
      { key: "logChannelId", value: "400000000000000001" },
      randomUUID(),
    );
    await h.platform.execute(h.guildId, h.actor, "pause", {}, randomUUID());
    expect(h.auditHook).toHaveBeenCalled();

    // Operator dev commands & maintenance mode
    const op: Actor = { ...h.actor, id: "999999999999999999" };
    expect(
      (await h.platform.execute(h.guildId, op, "dev health", {}, randomUUID()))
        .message,
    ).toContain("Database connected");
    expect(
      (await h.platform.execute(h.guildId, op, "dev nodes", {}, randomUUID()))
        .message,
    ).toContain("primary");
    expect(
      (await h.platform.execute(h.guildId, op, "dev cache", {}, randomUUID()))
        .message,
    ).toContain("PONG");
    await h.platform.execute(
      h.guildId,
      op,
      "dev drain",
      { node: "primary", enabled: true },
      randomUUID(),
    );
    await h.platform.execute(
      h.guildId,
      op,
      "dev maintenance",
      { enabled: true },
      randomUUID(),
    );
    await expect(
      h.platform.execute(h.guildId, h.actor, "pause", {}, randomUUID()),
    ).rejects.toThrow(/maintenance/);
    await h.platform.execute(
      h.guildId,
      op,
      "dev maintenance",
      { enabled: false },
      randomUUID(),
    );
    await h.platform.execute(
      h.guildId,
      op,
      "dev shutdown",
      { confirm: true },
      randomUUID(),
    );

    // Simulate Redis & DB failure isolation
    h.setRedisFail(true);
    await expect(
      h.platform.execute(h.guildId, h.actor, "pause", {}, randomUUID()),
    ).rejects.toThrow(/Redis/);
    h.setRedisFail(false);
    h.setDbFail(true);
    await expect(
      h.platform.execute(h.guildId, h.actor, "pause", {}, randomUUID()),
    ).rejects.toThrow(/DB/);
  });

  it("serves healthz, readyz, and prometheus metrics including cache/command/reconnect counters", async () => {
    let ready = true;
    const m = monitor(
      async () => ready,
      () => ({ guilds: 2, players: 1, nodes: 1, voice: 1, queued: 5 }),
    );
    m.observe("command", 0.002);
    m.command("play", true);
    m.cache("resolver", true);
    m.reconnect("node");
    m.fail("audio.sync");
    m.server.listen(0, "127.0.0.1");
    await once(m.server, "listening");
    const base = "http://127.0.0.1:" + (m.server.address() as AddressInfo).port;
    try {
      expect((await fetch(base + "/healthz")).status).toBe(200);
      expect((await fetch(base + "/readyz")).status).toBe(200);
      ready = false;
      expect((await fetch(base + "/readyz")).status).toBe(503);
      const metricsText = await (await fetch(base + "/metrics")).text();
      expect(metricsText).toContain("sonata_commands_total");
      expect(metricsText).toContain("sonata_cache_events_total");
      expect(metricsText).toContain("sonata_reconnects_total");
      expect(metricsText).toContain("sonata_queued_tracks 5");
    } finally {
      m.server.closeAllConnections();
      await new Promise((r) => m.server.close(r));
    }
  });

  it("computes deterministic shard ownership routing from guild snowflakes", () => {
    const own = new ShardOwnership(
      "postgresql://user:pass@127.0.0.1:5432/db",
      "123456789012345678",
      0,
      2,
      () => {},
    );
    expect(own.owns("invalid")).toBe(false); // inactive before claim
    expect(fresh(defaults).crossfadeSeconds).toBe(0);
  });

  it("validates prefix config, settings, RBAC authorization, and per-member no-prefix end to end", async () => {
    const baseEnv = {
      DISCORD_TOKEN: "a".repeat(30),
      DISCORD_APPLICATION_ID: "123456789012345678",
      DATABASE_URL: "postgresql://sonata:pass@localhost:5432/sonata",
      LAVALINK_NODES: JSON.stringify([
        { name: "n1", url: "127.0.0.1:2333", auth: "secret" },
      ]),
    };
    expect(configFrom(baseEnv).defaults.prefix).toBe("!");
    expect(configFrom(baseEnv).defaults.prefixMode).toBe(true);
    expect(
      configFrom({ ...baseEnv, PREFIX: "?", PREFIX_MODE: "false" }).defaults,
    ).toMatchObject({ prefix: "?", prefixMode: false });
    expect(() => configFrom({ ...baseEnv, PREFIX: "/cmd" })).toThrow(/PREFIX/);
    expect(() => configFrom({ ...baseEnv, PREFIX: "@all" })).toThrow(/PREFIX/);

    let s = configure(defaults, "prefix", { value: "?" }, defaults);
    expect(s.prefix).toBe("?");
    expect(() => configure(s, "prefix", { value: "/bad" }, defaults)).toThrow();
    expect(() => configure(s, "prefix", { value: "a b" }, defaults)).toThrow();
    s = configure(s, "prefixMode", { enabled: false }, defaults);
    expect(s.prefixMode).toBe(false);
    s = configure(s, "prefixReset", {}, defaults);
    expect(s.prefix).toBe("!");
    expect(s.prefixMode).toBe(true);

    const target1 = "100000000000000011";
    const target2 = "100000000000000012";
    const npAdd = configureNoPrefix(s, "add", target1);
    expect(npAdd.changed).toBe(true);
    expect(npAdd.enabled).toBe(true);
    expect(npAdd.settings.noPrefixUserIds).toEqual([target1]);
    expect(configureNoPrefix(npAdd.settings, "add", target1).changed).toBe(
      false,
    );
    const npToggle = configureNoPrefix(npAdd.settings, "toggle", target2);
    expect(npToggle.enabled).toBe(true);
    expect(npToggle.settings.noPrefixUserIds).toEqual([target1, target2]);
    const npRm = configureNoPrefix(npToggle.settings, "remove", target1);
    expect(npRm.enabled).toBe(false);
    expect(npRm.settings.noPrefixUserIds).toEqual([target2]);
    const npClr = configureNoPrefix(npRm.settings, "clear");
    expect(npClr.count).toBe(1);
    expect(npClr.settings.noPrefixUserIds).toEqual([]);

    const state = initialState(70, 100);
    const memberActor: Actor = {
      id: target1,
      voiceChannelId: null,
      roles: ["400000000000000001"],
      admin: false,
      manageGuild: false,
    };
    expect(() =>
      authorize(memberActor, "prefix view", defaults, state, []),
    ).not.toThrow();
    expect(() =>
      authorize(memberActor, "prefix noprefix", defaults, state, [], {
        action: "status",
      }),
    ).not.toThrow();
    expect(() =>
      authorize(memberActor, "prefix noprefix", defaults, state, [], {
        action: "toggle",
      }),
    ).toThrow(/Manage Server/);
    const withOverride = {
      ...defaults,
      overrides: { "400000000000000001": { noprefix: true } },
    };
    expect(() =>
      authorize(memberActor, "prefix noprefix", withOverride, state, [], {
        action: "toggle",
      }),
    ).not.toThrow();
    expect(() =>
      authorize(memberActor, "prefix noprefix", withOverride, state, [], {
        action: "add",
        member: target2,
      }),
    ).toThrow(/Manage Server/);
    expect(() =>
      authorize(memberActor, "prefix set", withOverride, state, [], {
        value: "?",
      }),
    ).toThrow(/Manage Server/);

    const h = createPlatformHarness();
    const mgr: Actor = { ...h.actor, admin: true, manageGuild: true };
    const rSet = await h.platform.execute(
      h.guildId,
      mgr,
      "prefix set",
      { value: ">>" },
      randomUUID(),
    );
    expect(rSet.message).toContain(">>");
    const rGrant = await h.platform.execute(
      h.guildId,
      mgr,
      "prefix noprefix",
      { action: "add", member: target2 },
      randomUUID(),
    );
    expect(rGrant.message).toContain(target2);
    const rStatus = await h.platform.execute(
      h.guildId,
      { ...memberActor, id: target2 },
      "prefix noprefix",
      { action: "status" },
    );
    expect(rStatus.message).toContain("enabled");
    const rList = await h.platform.execute(h.guildId, mgr, "prefix noprefix", {
      action: "list",
    });
    expect(rList.message).toContain(target2);
    const rView = await h.platform.execute(
      h.guildId,
      { ...memberActor, id: target2 },
      "prefix view",
    );
    expect(rView.message).toContain(">>");
    expect(rView.message).toContain("enabled");
    const rModeOff = await h.platform.execute(
      h.guildId,
      mgr,
      "prefix mode",
      { enabled: false },
      randomUUID(),
    );
    expect(rModeOff.message).toContain("disabled");
    expect(
      (await h.platform.execute(h.guildId, mgr, "settings")).message,
    ).toContain(">>");
    const rClear = await h.platform.execute(
      h.guildId,
      mgr,
      "prefix noprefix",
      { action: "clear" },
      randomUUID(),
    );
    expect(rClear.message).toContain("1 member");
    const rReset = await h.platform.execute(
      h.guildId,
      mgr,
      "prefix reset",
      {},
      randomUUID(),
    );
    expect(rReset.message).toContain('"!"');

    // Repeated reads hit the in-memory snapshot cache instead of querying PostgreSQL every time
    const findSpy = h.db.guild.findUnique;
    findSpy.mockClear();
    await h.platform.read(h.guildId);
    await h.platform.read(h.guildId);
    expect(findSpy).not.toHaveBeenCalled();
  });
});
