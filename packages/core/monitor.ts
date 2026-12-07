import { createServer } from "node:http";
import {
  collectDefaultMetrics,
  Registry,
  Histogram,
  Gauge,
  Counter,
} from "@prometheus-io/client";

export interface MonitorSnapshot {
  guilds: number;
  players: number;
  nodes: number;
  voice: number;
  queued?: number;
}

export function monitor(
  ready: () => Promise<boolean>,
  snapshot: () => MonitorSnapshot,
) {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const latency = new Histogram({
    name: "sonata_operation_seconds",
    help: "Wall time by operation including service I/O",
    labelNames: ["operation"],
    buckets: [0.001, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
    registers: [registry],
  });
  const failures = new Counter({
    name: "sonata_failures_total",
    help: "Supervised failures by subsystem",
    labelNames: ["subsystem"],
    registers: [registry],
  });
  const commands = new Counter({
    name: "sonata_commands_total",
    help: "Executed commands by name and outcome",
    labelNames: ["command", "outcome"],
    registers: [registry],
  });
  const cacheEvents = new Counter({
    name: "sonata_cache_events_total",
    help: "Cache lookups by layer and outcome",
    labelNames: ["cache", "result"],
    registers: [registry],
  });
  const reconnects = new Counter({
    name: "sonata_reconnects_total",
    help: "Audio node and voice reconnection events",
    labelNames: ["kind"],
    registers: [registry],
  });
  for (const k of ["guilds", "players", "nodes", "voice"] as const) {
    new Gauge({
      name: "sonata_" + k,
      help: "Current " + k,
      registers: [registry],
      collect() {
        this.set(snapshot()[k]);
      },
    });
  }
  new Gauge({
    name: "sonata_queued_tracks",
    help: "Current queued tracks across active players",
    registers: [registry],
    collect() {
      this.set(snapshot().queued ?? 0);
    },
  });
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      if (req.method !== "GET") {
        res.writeHead(405).end();
        return;
      }
      if (req.url === "/healthz") {
        res.end("alive");
        return;
      }
      if (req.url === "/readyz") {
        const up = await ready();
        res.writeHead(up ? 200 : 503).end(up ? "ready" : "unavailable");
        return;
      }
      if (req.url === "/metrics") {
        res.setHeader("Content-Type", registry.contentType);
        res.end(await registry.metrics());
        return;
      }
      res.writeHead(404).end();
    } catch {
      res.writeHead(503).end("unavailable");
    }
  });
  server.requestTimeout = 6000;
  server.headersTimeout = 5000;
  return {
    server,
    observe: (operation: string, seconds: number) =>
      latency.observe({ operation }, seconds),
    fail: (scope: string) => failures.inc({ subsystem: scope.split(".")[0] }),
    command: (command: string, ok: boolean) =>
      commands.inc({ command, outcome: ok ? "ok" : "error" }),
    cache: (layer: string, hit: boolean) =>
      cacheEvents.inc({ cache: layer, result: hit ? "hit" : "miss" }),
    reconnect: (kind: "node" | "voice") => reconnects.inc({ kind }),
  };
}
