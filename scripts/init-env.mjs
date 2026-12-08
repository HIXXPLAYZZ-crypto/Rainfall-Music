import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const args = new Set(process.argv.slice(2));
const native = args.has("--native");
const single = args.has("--single");
const force = args.has("--force");

const secret = () => randomBytes(32).toString("hex");
const pg = secret();
const redis = secret();
const primaryAuth = secret();
const secondaryAuth = secret();

const primaryHost = native ? "127.0.0.1:2333" : "lavalink:2333";
const secondaryHost = native ? "127.0.0.1:2334" : "lavalink-secondary:2333";

const lavalinkNodes = [
  {
    name: "primary",
    url: primaryHost,
    auth: primaryAuth,
    secure: false,
    region: "primary",
    priority: 2,
  },
  ...(single
    ? []
    : [
        {
          name: "secondary",
          url: secondaryHost,
          auth: secondaryAuth,
          secure: false,
          region: "secondary",
          priority: 1,
        },
      ]),
];

const values = {
  POSTGRES_PASSWORD: pg,
  REDIS_PASSWORD: redis,
  LAVALINK_PASSWORD: primaryAuth,
  LAVALINK_SECONDARY_PASSWORD: secondaryAuth,
  DATABASE_URL: "postgresql://sonata:" + pg + "@127.0.0.1:5432/sonata",
  REDIS_URL: "redis://:" + redis + "@127.0.0.1:6379",
  LAVALINK_NODES: JSON.stringify(lavalinkNodes),
  SESSION_SECRET: secret(),
  TOKEN_ENCRYPTION_KEY: secret(),
};

let result = await readFile(
  new URL("../.env.example", import.meta.url),
  "utf8",
);
for (const [k, v] of Object.entries(values)) {
  result = result.replace(new RegExp("^" + k + "=$", "m"), k + "=" + v);
}
result += "\nGRAFANA_ADMIN_PASSWORD=" + secret() + "\n";

await writeFile(".env", result, { flag: force ? "w" : "wx", mode: 0o600 });
console.log(
  `Created .env (${native ? "native" : "docker-compose"}, ${lavalinkNodes.length} Lavalink node${lavalinkNodes.length === 1 ? "" : "s"}). Fill in DISCORD_TOKEN, DISCORD_APPLICATION_ID, and OWNER_IDS.`,
);
