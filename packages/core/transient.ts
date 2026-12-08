import { createClient } from "redis";
import { createHash } from "node:crypto";
import { PublicError } from "./contracts.js";

export interface TransientClient {
  readonly isOpen: boolean;
  readonly isReady: boolean;
  on(event: string, listener: (err: unknown) => void): unknown;
  connect(): Promise<unknown>;
  close(): Promise<unknown>;
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    options?: { EX?: number; PX?: number; NX?: boolean },
  ): Promise<string | null>;
  getDel(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
  ping(): Promise<string>;
  dbSize(): Promise<number>;
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
}

export const redisClient = (url: string) =>
  createClient({
    url,
    disableOfflineQueue: true,
    commandsQueueMaxLength: 2000,
    socket: { connectTimeout: 4000 },
  });

/**
 * Bounded single-instance in-memory transient store used when REDIS_URL is omitted.
 * Not shared across processes; multi-shard deployments enforce REDIS_URL in configFrom().
 */
export function memoryRedisClient(maxEntries = 10_000): TransientClient {
  const kv = new Map<string, { value: string; expiresAt: number }>();
  const sets = new Map<string, { members: Set<string>; expiresAt: number }>();
  let open = false;

  const prune = (now = Date.now()) => {
    for (const [k, v] of kv) if (v.expiresAt <= now) kv.delete(k);
    for (const [k, s] of sets) if (s.expiresAt <= now) sets.delete(k);
  };

  return {
    get isOpen() {
      return open;
    },
    get isReady() {
      return open;
    },
    on() {
      return this;
    },
    async connect() {
      open = true;
    },
    async close() {
      open = false;
      kv.clear();
      sets.clear();
    },
    async get(key) {
      const entry = kv.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= Date.now()) {
        kv.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(key, value, options) {
      const now = Date.now();
      const existing = kv.get(key);
      if (existing && existing.expiresAt <= now) kv.delete(key);
      if (options?.NX && kv.has(key)) return null;
      if (!kv.has(key) && kv.size >= maxEntries) {
        prune(now);
        if (kv.size >= maxEntries) kv.delete(kv.keys().next().value!);
      }
      const ttlMs =
        options?.PX ?? (options?.EX ? options.EX * 1000 : 86_400_000);
      kv.set(key, { value, expiresAt: now + Math.max(1, ttlMs) });
      return "OK";
    },
    async getDel(key) {
      const entry = kv.get(key);
      kv.delete(key);
      if (!entry || entry.expiresAt <= Date.now()) return null;
      return entry.value;
    },
    async del(key) {
      return kv.delete(key) ? 1 : 0;
    },
    async ping() {
      return "MEMORY";
    },
    async dbSize() {
      prune();
      return kv.size + sets.size;
    },
    async eval(_script, options) {
      const key = options.keys[0]!;
      const member = options.arguments[0]!;
      const now = Date.now();
      let entry = sets.get(key);
      if (entry && entry.expiresAt <= now) {
        sets.delete(key);
        entry = undefined;
      }
      if (!entry) {
        if (sets.size >= maxEntries) {
          prune(now);
          if (sets.size >= maxEntries) sets.delete(sets.keys().next().value!);
        }
        entry = { members: new Set(), expiresAt: now + 3_600_000 };
        sets.set(key, entry);
      }
      entry.members.add(member);
      entry.expiresAt = now + 3_600_000;
      return entry.members.size;
    },
  };
}

export class Transient {
  constructor(readonly client: TransientClient) {}
  async key(key: string) {
    return this.client.get("sonata:" + key);
  }
  async take(key: string) {
    return this.client.getDel("sonata:" + key);
  }
  async put(key: string, value: string, ttl: number) {
    await this.client.set("sonata:" + key, value, { EX: ttl });
  }
  async cooldown(user: string, guild: string, ms: number) {
    if (
      ms &&
      !(await this.client.set("sonata:rate:" + guild + ":" + user, "1", {
        PX: ms,
        NX: true,
      }))
    ) {
      throw new PublicError(
        "Controls are cooling down. Try again in a moment.",
      );
    }
  }
  async vote(guild: string, track: string, user: string) {
    return Number(
      await this.client.eval(
        "redis.call('SADD',KEYS[1],ARGV[1]); redis.call('EXPIRE',KEYS[1],3600); return redis.call('SCARD',KEYS[1])",
        { keys: ["sonata:votes:" + guild + ":" + track], arguments: [user] },
      ),
    );
  }
  searchKey(query: string, sources: string[]) {
    return (
      "search:" +
      createHash("sha256")
        .update(sources.join(",") + "\0" + query)
        .digest("hex")
    );
  }
  kv() {
    const normalize = (key: string) =>
      key.startsWith("web:") ? key : "web:" + key;
    return {
      get: (key: string) => this.key(normalize(key)),
      set: (key: string, value: string, ttl: number) =>
        this.put(normalize(key), value, ttl),
      take: (key: string) => this.client.getDel("sonata:" + normalize(key)),
      del: async (key: string) => {
        await this.client.del("sonata:" + normalize(key));
      },
    };
  }
}
