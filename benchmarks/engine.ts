import { cpus, platform, release, arch, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import {
  initialState,
  transition,
  type Track,
} from "../packages/engine/state.js";
import { Resolver } from "../packages/engine/providers.js";
import { LoadType, type Track as RawTrack } from "shoukaku";

const size = 1000,
  samples = 10000,
  warmup = 2000;
const tracks: Track[] = Array.from({ length: size + 1 }, (_, i) => ({
  id: String(i),
  encoded: "synthetic-" + i,
  title: "Track " + i,
  artist: "Artist " + (i % 50),
  source: "benchmark",
  durationMs: 210000,
  isStream: false,
  seekable: true,
  requestedBy: String(i % 80),
}));
const state = transition(initialState(), { type: "add", tracks }, Date.now(), {
  maxQueue: size,
  maxPerUser: size,
});
const input: RawTrack = {
  encoded: "synthetic",
  info: {
    identifier: "t",
    title: "Track",
    author: "Artist",
    length: 123000,
    isStream: false,
    isSeekable: true,
    position: 0,
    sourceName: "soundcloud",
  },
  pluginInfo: {},
};
const cached = new Resolver(
  () => [
    {
      name: "local",
      available: ["soundcloud"],
      resolve: async () => ({ loadType: LoadType.SEARCH, data: [input] }),
    },
  ],
  ["soundcloud"],
);
await cached.search("cached search", "0");
function summary(times: number[]) {
  times.sort((a, b) => a - b);
  const at = (q: number) =>
    Number(times[Math.ceil(times.length * q) - 1]!.toFixed(3));
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}
function run(fn: (i: number) => unknown) {
  for (let i = 0; i < warmup; i++) fn(i);
  const values: number[] = [];
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    fn(i);
    values.push((performance.now() - start) * 1000);
  }
  return summary(values);
}
const values: Record<string, ReturnType<typeof summary>> = {};
values["pause transition"] = run(() => transition(state, { type: "pause" }));
values["move last queue item to first"] = run(() =>
  transition(state, { type: "move", from: size - 1, to: 0 }),
);
values["skip current track"] = run(() => transition(state, { type: "skip" }));
for (let i = 0; i < warmup; i++) await cached.search("cached search", "1");
const reads: number[] = [];
for (let i = 0; i < samples; i++) {
  const start = performance.now();
  await cached.search("cached search", "1");
  reads.push((performance.now() - start) * 1000);
}
values["in-memory provider cache hit"] = summary(reads);
console.log(
  JSON.stringify(
    {
      measuredAt: new Date().toISOString(),
      host: {
        os: platform() + " " + release() + " " + arch(),
        cpu: cpus()[0]?.model,
        logicalCPUs: cpus().length,
        ramGiB: Math.round(totalmem() / 1024 ** 3),
        node: process.version,
      },
      unit: "microseconds per operation",
      dataset: {
        pendingTracks: size,
        samplesPerOperation: samples,
        warmupPerOperation: warmup,
      },
      scope:
        "One process, one synthetic guild, in-memory operations only. Includes timer overhead and GC. Excludes storage, network, and audible latency.",
      values,
    },
    null,
    2,
  ),
);
