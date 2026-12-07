import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, writeFile, unlink, rmdir, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BoundedRest } from "../packages/engine/providers.js";
import { LoadType, Node, Shoukaku, Connectors } from "shoukaku";
import { Client } from "discord.js";

// Requires a real, local Lavalink with local:true and a shared fixture directory.
const address = process.env.TEST_LAVALINK_URL,
  password = process.env.TEST_LAVALINK_PASSWORD;
describe.skipIf(!address || !password)(
  "Lavalink v4 real HTTP integration",
  () => {
    let dir: string, filename: string, rest: BoundedRest;
    const client = new Client({ intents: [] });
    beforeAll(async () => {
      const u = new URL(address!);
      const opts = {
        name: "test",
        url: u.host,
        auth: password!,
        secure: u.protocol === "https:",
      };
      const manager = new Shoukaku(new Connectors.DiscordJS(client), []);
      rest = new BoundedRest(new Node(manager, opts), opts);
      dir = await mkdtemp(
        path.join(process.env.TEST_MEDIA_DIR ?? tmpdir(), "sonata-audio-"),
      );
      if (process.env.TEST_NODE_MEDIA_DIR) await chmod(dir, 0o755);
      filename = path.join(dir, "fixture.wav");
      const wave = Buffer.alloc(44 + 16000);
      wave.write("RIFF", 0);
      wave.writeUInt32LE(wave.length - 8, 4);
      wave.write("WAVEfmt ", 8);
      wave.writeUInt32LE(16, 16);
      wave.writeUInt16LE(1, 20);
      wave.writeUInt16LE(1, 22);
      wave.writeUInt32LE(8000, 24);
      wave.writeUInt32LE(16000, 28);
      wave.writeUInt16LE(2, 32);
      wave.writeUInt16LE(16, 34);
      wave.write("data", 36);
      wave.writeUInt32LE(16000, 40);
      await writeFile(filename, wave);
    });
    afterAll(async () => {
      if (filename) await unlink(filename);
      if (dir) await rmdir(dir);
      await client.destroy();
    });
    it("reports the DAVE-capable version and denies unauthenticated node access", async () => {
      const info = await rest.getLavalinkInfo();
      expect(info?.version.major).toBe(4);
      expect(info!.version.minor).toBeGreaterThanOrEqual(2);
      expect(info!.sourceManagers).toContain("local");
      expect(info!.sourceManagers).not.toContain("http");
      const response = await fetch(address + "/v4/info");
      expect(response.status).toBe(401);
      await response.body?.cancel();
    });
    it("loads a generated PCM WAV, returns an encoded track, and decodes its duration", async () => {
      const nodePath = process.env.TEST_NODE_MEDIA_DIR
        ? path.posix.join(
            process.env.TEST_NODE_MEDIA_DIR,
            path.basename(dir),
            path.basename(filename),
          )
        : filename;
      const result = await rest.resolve(nodePath);
      expect(result?.loadType).toBe(LoadType.TRACK);
      if (result?.loadType !== LoadType.TRACK)
        throw Error("Expected one playable local track.");
      const track = await rest.decode(result.data.encoded);
      expect(track?.info.sourceName).toBe("local");
      expect(track?.info.length).toBe(1000);
      expect(track?.info.isSeekable).toBe(true);
    });
  },
);
