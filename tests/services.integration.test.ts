import { beforeAll, afterAll, it, describe, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { dbClient, Store } from "../packages/core/store.js";
import { defaults } from "../packages/core/settings.js";
import { redisClient, Transient } from "../packages/core/transient.js";
import { MusicPlatform, type Audio } from "../packages/core/platform.js";
import { ShardOwnership } from "../packages/core/ownership.js";
import type { Track } from "../packages/engine/state.js";
const enabled = !!(process.env.TEST_DATABASE_URL && process.env.TEST_REDIS_URL);
describe.skipIf(!enabled)(
  "PostgreSQL and Redis integration with an in-process audio test double",
  () => {
    const user = String(
      BigInt("0x" + randomUUID().replaceAll("-", "").slice(0, 14)) +
        10000000000000000n,
    );
    const guild = String(BigInt(user) + 1n),
      guest = {
        id: user,
        voiceChannelId: "20000000000000001",
        roles: [],
        admin: true,
        manageGuild: true,
        listeners: 2,
      };
    const track = (q: string): Track => ({
      id: randomUUID(),
      encoded: q,
      title: q,
      artist: "integration artist",
      source: "test",
      durationMs: 100000,
      isStream: false,
      seekable: true,
      requestedBy: user,
      explicit: false,
    });
    let fail = false;
    const audio: Audio = {
      async search(q) {
        return [track(q)];
      },
      async sync() {
        if (fail) throw Error("offline");
      },
      async recommend() {
        return null;
      },
      nodes: () => [],
    };
    let store: Store, core: MusicPlatform, cache: Transient;
    beforeAll(async () => {
      store = new Store(dbClient(process.env.TEST_DATABASE_URL!), {
        ...defaults,
        cooldownSeconds: 0,
      });
      cache = new Transient(redisClient(process.env.TEST_REDIS_URL!));
      cache.client.on("error", () => {});
      await cache.client.connect();
      core = new MusicPlatform(store, cache, audio, {
        owners: [],
        owns: () => true,
        log: () => {},
        shutdown: () => {},
        lyrics: {},
      });
    });
    afterAll(async () => {
      if (core) await core.close();
      if (store) {
        await store.db.guild.deleteMany({ where: { id: guild } });
        await store.db.user.deleteMany({ where: { id: user } });
        await store.db.$disconnect();
      }
      if (cache?.client.isOpen) await cache.client.close();
    });
    it("serializes concurrent requests, rejects duplicate receipts and stale queue indices", async () => {
      await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          core.execute(
            guild,
            guest,
            "play",
            { query: user + "-" + i },
            randomUUID(),
          ),
        ),
      );
      const snap = await core.read(guild);
      expect(snap.state.queue).toHaveLength(11);
      const id = randomUUID();
      await core.execute(
        guild,
        guest,
        "queue swap",
        { from: 1, to: 2, expectedRevision: snap.revision },
        id,
      );
      await expect(
        core.execute(guild, guest, "queue clear", {
          expectedRevision: snap.revision,
        }),
      ).rejects.toThrow(/changed/);
      await expect(
        core.execute(guild, guest, "queue clear", {}, id),
      ).rejects.toThrow(/already/);
      expect((await core.read(guild)).state.queue).toHaveLength(11);
    });
    it("persists desired state when audio fails, recovers on restart and ignores late end events", async () => {
      fail = true;
      await expect(core.execute(guild, guest, "pause")).rejects.toThrow(
        /saved/,
      );
      expect((await store.read(guild)).state.paused).toBe(true);
      fail = false;
      await core.restore();
      await core.execute(guild, guest, "resume");
      const prev = (await core.read(guild)).state.current!;
      await core.execute(guild, guest, "skip");
      const next = await core.read(guild);
      await core.ended(guild, prev.id, "finished");
      expect((await core.read(guild)).state.current?.id).toBe(
        next.state.current?.id,
      );
    });
    it("enforces private playlist ownership, export and deletion", async () => {
      await core.execute(guild, guest, "favorite");
      await core.execute(guild, guest, "queue save", { name: "Set" });
      const shared = await core.execute(guild, guest, "playlist share", {
        name: "Set",
      });
      const pid = shared.message.split(" ").at(-1)!;
      expect(
        (await core.execute(guild, guest, "playlist view", { name: pid })).data,
      ).toBeInstanceOf(Array);
      await core.execute(guild, guest, "playlist privacy", {
        name: "Set",
        public: false,
      });
      const other = String(BigInt(user) + 2n);
      await expect(
        core.execute(guild, { ...guest, id: other }, "playlist view", {
          name: pid,
        }),
      ).rejects.toThrow(/unavailable/);
      await core.execute(guild, guest, "privacy delete", { confirm: true });
      const exportData = (await core.execute(guild, guest, "privacy export"))
        .data;
      expect(exportData).toMatchObject({
        favorites: [],
        history: [],
        playlists: [],
        historyEnabled: false,
      });
    });
    it("fails closed when Redis is disconnected and preserves committed SQL state", async () => {
      const offline = redisClient(process.env.TEST_REDIS_URL!);
      offline.on("error", () => {});
      await offline.connect();
      await offline.close();
      const unavailable = new MusicPlatform(
        store,
        new Transient(offline),
        audio,
        {
          owners: [],
          owns: () => true,
          log: () => {},
          shutdown: () => {},
          lyrics: {},
        },
      );
      const before = await core.read(guild);
      try {
        await expect(
          unavailable.execute(guild, guest, "queue clear"),
        ).rejects.toThrow();
        expect((await core.read(guild)).revision).toBe(before.revision);
      } finally {
        await unavailable.close();
      }
    });
    it("rolls a transaction back when a dedicated database connection fails", async () => {
      const before = await core.read(guild);
      await expect(
        store.transaction(guild, async (tx) => {
          await store.persist(tx, guild, { ...before.state, volume: 1 });
          await tx.$queryRaw`SELECT pg_terminate_backend(pg_backend_pid())`;
        }),
      ).rejects.toThrow();
      expect((await core.read(guild)).revision).toBe(before.revision);
    });
    it("keeps private artist interests scoped to their owner and persists user locale", async () => {
      await core.execute(guild, guest, "favorite", { kind: "artist" });
      const saved = await core.execute(guild, guest, "favorites", {
        kind: "artist",
      });
      expect(saved.data).toEqual([{ name: "integration artist" }]);
      await core.execute(guild, guest, "privacy language", { locale: "hi" });
      expect(await core.userLocale(user)).toBe("hi");
    });
    it("uses one-time Redis operations and refuses duplicate shard owners", async () => {
      const key = randomUUID();
      const kv = cache.kv();
      await kv.set(key, "value", 10);
      expect(await Promise.all([kv.take(key), kv.take(key)])).toContain(null);
      const otherConn = new ShardOwnership(
        process.env.TEST_DATABASE_URL!,
        guild,
        0,
        1,
        () => {},
      );
      const sameShard = new ShardOwnership(
        process.env.TEST_DATABASE_URL!,
        guild,
        0,
        1,
        () => {},
      );
      try {
        await otherConn.claim();
        expect(otherConn.owns(guild)).toBe(true);
        await expect(sameShard.claim()).rejects.toThrow(/owns/);
      } finally {
        await otherConn.close();
        await store.db.deployment.deleteMany({ where: { appId: guild } });
      }
    });
  },
);
