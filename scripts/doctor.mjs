import "dotenv/config";
import { createConnection } from "node:net";
import { configFrom } from "../packages/core/config.js";

function probeTcp(host, port, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function splitHostPort(target, fallbackPort) {
  const idx = target.lastIndexOf(":");
  if (idx === -1) return [target, fallbackPort];
  return [
    target.slice(0, idx).replace(/^\[|\]$/g, ""),
    Number(target.slice(idx + 1)) || fallbackPort,
  ];
}

const major = Number(process.versions.node.split(".")[0]);
if (major < 24) {
  console.error(
    `Unsupported Node.js ${process.version}. Expected Node.js 26.x (see package.json engines).`,
  );
  process.exit(1);
}
if (major < 26) {
  console.warn(
    `Warning: Node.js ${process.version} detected; production targets Node.js >=26.13.0 <27.`,
  );
}

let cfg;
try {
  cfg = configFrom(process.env);
} catch (err) {
  console.error(
    "Environment validation failed:",
    err instanceof Error ? err.message : err,
  );
  process.exit(1);
}

console.log("Environment validation: OK");
console.log(`- Shard: ${cfg.SHARD_ID} of ${cfg.SHARD_COUNT}`);
console.log(
  `- Dashboard: ${cfg.DASHBOARD_ENABLED ? cfg.DASHBOARD_URL : "disabled"}`,
);
console.log(`- Search sources: ${cfg.defaults.searchSources.join(", ")}`);
console.log(
  `- Direct media spool: ${cfg.MEDIA_DIR ?? "disabled (set MEDIA_DIR to enable)"}`,
);

const pgUrl = new URL(cfg.DATABASE_URL);
const pgHost = pgUrl.hostname;
const pgPort = Number(pgUrl.port) || 5432;

const checks = [
  { label: "PostgreSQL", host: pgHost, port: pgPort },
  ...(cfg.REDIS_URL
    ? (() => {
        const redisUrl = new URL(cfg.REDIS_URL);
        return [
          {
            label: "Redis",
            host: redisUrl.hostname,
            port: Number(redisUrl.port) || 6379,
          },
        ];
      })()
    : []),
  ...cfg.nodes.map((n) => {
    const [host, port] = splitHostPort(n.url, 2333);
    return {
      label: `Lavalink (${n.name})`,
      host,
      port,
      dockerOnly: host === "lavalink" || host === "lavalink-secondary",
    };
  }),
];
if (!cfg.REDIS_URL) {
  console.log(
    "- Transient store: in-memory single-shard mode (REDIS_URL unset)",
  );
}

let failed = false;
console.log("Service reachability:");
for (const c of checks) {
  const ok = await probeTcp(c.host, c.port);
  const note =
    !ok && c.dockerOnly
      ? " (Docker Compose internal hostname; check inside the container network with `docker compose exec bot`)"
      : "";
  console.log(
    `- ${c.label} [${c.host}:${c.port}]: ${ok ? "OK" : "UNREACHABLE"}${note}`,
  );
  if (!ok) failed = true;
}

if (failed) {
  console.error(
    "\nOne or more backing services are unreachable. Start Docker Compose (`docker compose up -d`) or local PostgreSQL, Redis, and Lavalink services.",
  );
  process.exit(1);
}
