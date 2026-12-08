import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { mkdir, open, readFile, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
const root = process.cwd();
async function envDatabaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  if (!existsSync(join(root, ".env"))) return undefined;
  const text = await readFile(join(root, ".env"), "utf8");
  for (const raw of text.splitlines ? text.splitlines() : text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startswith?.("#") || line.startsWith("#")) continue;
    if (line.startsWith("DATABASE_URL="))
      return line.slice("DATABASE_URL=".length).trim();
  }
}
async function hasLocalPostgres() {
  return await new Promise((ok) => {
    const p = spawn(
      "docker",
      ["compose", "--profile", "local-db", "ps", "-q", "postgres"],
      {
        cwd: root,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("error", () => ok(false));
    p.on("close", () => ok(out.trim().length > 0));
  });
}
async function compose(args, { read, write } = {}) {
  const input = read ? await open(read, "r") : undefined;
  const output = write ? await open(write, "wx", 0o600) : undefined;
  try {
    await new Promise((ok, fail) => {
      const p = spawn("docker", ["compose", ...args], {
        cwd: root,
        stdio: [input?.fd ?? "inherit", output?.fd ?? "inherit", "inherit"],
        windowsHide: true,
      });
      p.on("error", fail);
      p.on("close", (code) =>
        code === 0
          ? ok()
          : fail(Error("Docker Compose failed (" + code + ").")),
      );
    });
  } finally {
    await input?.close();
    await output?.close();
  }
}
async function backup() {
  const dir = resolve(
    process.argv[3] ?? "backups",
    new Date().toISOString().replace(/[:.]/g, "-"),
  );
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (await hasLocalPostgres()) {
    await compose(
      [
        "exec",
        "-T",
        "postgres",
        "pg_dump",
        "-U",
        "sonata",
        "-d",
        "sonata",
        "-Fc",
      ],
      { write: join(dir, "library.dump") },
    );
  } else {
    const dbUrl = await envDatabaseUrl();
    if (!dbUrl)
      throw Error("Neither local postgres service nor DATABASE_URL was found.");
    await compose(
      [
        "run",
        "--no-deps",
        "-T",
        "--rm",
        "--entrypoint",
        "pg_dump",
        "postgres",
        dbUrl,
        "-Fc",
      ],
      { write: join(dir, "library.dump") },
    );
  }
  await compose(
    [
      "run",
      "--no-deps",
      "-T",
      "--rm",
      "bot",
      "tar",
      "-C",
      "/media",
      "-cf",
      "-",
      ".",
    ],
    { write: join(dir, "media.tar") },
  );
  console.log("Backup saved to " + dir);
  return dir;
}
switch (process.argv[2]) {
  case "backup":
    await backup();
    break;
  case "restore": {
    if (!process.argv[3] || process.argv[4] !== "--confirm-replace")
      throw Error(
        "Usage: node scripts/ops.mjs restore BACKUP_DIR --confirm-replace (replaces the target database).",
      );
    const dir = resolve(process.argv[3]);
    for (const n of ["library.dump", "media.tar"])
      if (!(await stat(join(dir, n))).size)
        throw Error("Empty backup file: " + n);
    await compose(["stop", "bot"]);
    const localDb = await hasLocalPostgres();
    if (localDb) {
      await compose([
        "--profile",
        "local-db",
        "up",
        "-d",
        "--wait",
        "postgres",
      ]);
      await compose(["exec", "-T", "postgres", "pg_restore", "--list"], {
        read: join(dir, "library.dump"),
      });
    }
    await compose(
      [
        "run",
        "--no-deps",
        "-T",
        "--rm",
        "bot",
        "tar",
        "-C",
        "/media",
        "-xf",
        "-",
      ],
      { read: join(dir, "media.tar") },
    );
    if (localDb) {
      await compose(
        [
          "exec",
          "-T",
          "postgres",
          "pg_restore",
          "-U",
          "sonata",
          "-d",
          "sonata",
          "--clean",
          "--if-exists",
          "--single-transaction",
          "--no-owner",
        ],
        { read: join(dir, "library.dump") },
      );
    }
    await compose(["run", "--rm", "-T", "migrate"]);
    await compose(["up", "-d", "bot"]);
    break;
  }
  case "update":
    await backup();
    await compose(["pull", "redis", "lavalink"]);
    await compose(["build", "--pull", "bot"]);
    await compose(["run", "--rm", "-T", "migrate"]);
    await compose(["up", "-d", "bot"]);
    break;
  default:
    throw Error("Choose backup, restore or update.");
}
