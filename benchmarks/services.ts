import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { dbClient, Store } from "../packages/core/store.js";
import { defaults } from "../packages/core/settings.js";
import { Transient, redisClient } from "../packages/core/transient.js";
import { MusicPlatform, type Audio } from "../packages/core/platform.js";
if (!process.env.TEST_DATABASE_URL || !process.env.TEST_REDIS_URL)
  throw Error(
    "Set TEST_DATABASE_URL and TEST_REDIS_URL to disposable service databases.",
  );
const id = String(
  10000000000000000n +
    BigInt("0x" + randomUUID().replaceAll("-", "").slice(0, 14)),
);
const actor = {
  id,
  voiceChannelId: id,
  admin: true,
  manageGuild: true,
  roles: [],
  listeners: 1,
};
const store = new Store(dbClient(process.env.TEST_DATABASE_URL), {
  ...defaults,
  cooldownSeconds: 0,
});
const client = redisClient(process.env.TEST_REDIS_URL);
client.on("error", () => console.error("Redis unavailable"));
await client.connect();
const cache = new Transient(client);
const audio: Audio = {
  async search(q) {
    return [
      {
        id: randomUUID(),
        encoded: q,
        title: q,
        artist: "Benchmark",
        source: "fixture",
        durationMs: 60000,
        isStream: false,
        seekable: true,
        requestedBy: id,
      },
    ];
  },
  async recommend() {
    return null;
  },
  nodes() {
    return [];
  },
  async sync() {},
};
const core = new MusicPlatform(store, cache, audio, {
  owns: (g) => g === id,
  owners: [],
  log: () => {},
  shutdown: () => {},
  lyrics: {},
});
const rows: {
  operation: string;
  n: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}[] = [];
async function measure(
  name: string,
  run: (i: number) => Promise<unknown>,
  batch = 1,
) {
  const samples: number[] = [];
  for (let warm = 0; warm < 12; warm++) await run(warm);
  for (let j = 0; j < 200; j += batch) {
    await Promise.all(
      Array.from({ length: batch }, async (_, k) => {
        const t = performance.now();
        await run(j + k);
        samples.push(performance.now() - t);
      }),
    );
  }
  samples.sort((a, b) => a - b);
  const q = (v: number) =>
    Number(samples[Math.ceil(v * samples.length) - 1].toFixed(3));
  rows.push({
    operation: name,
    n: samples.length,
    p50Ms: q(0.5),
    p95Ms: q(0.95),
    p99Ms: q(0.99),
  });
}
try {
  await core.execute(id, actor, "play", { query: id });
  await measure("Durable volume command (sequential)", (i) =>
    core.execute(id, actor, "volume", { value: i % 101 }, randomUUID()),
  );
  await measure(
    "Durable volume command (eight concurrent)",
    (i) => core.execute(id, actor, "volume", { value: i % 101 }, randomUUID()),
    8,
  );
  await measure("Cached search through command service", () =>
    core.execute(id, actor, "search", { query: id }),
  );
  await measure("Snapshot read through Prisma", () => core.read(id));
  console.log(
    JSON.stringify(
      {
        at: new Date().toISOString(),
        node: process.version,
        os: os.platform() + " " + os.release(),
        cpu: os.cpus()[0]?.model ?? "unknown",
        logicalCpus: os.cpus().length,
        notes:
          "Local PostgreSQL and Redis over TCP. One guild, single current track. Audio test double, synthetic requester, no Discord network traffic.",
        results: rows,
      },
      null,
      2,
    ),
  );
} finally {
  await core.close();
  await store.db.guild.deleteMany({ where: { id } });
  await store.db.$disconnect();
  await client.close();
}
