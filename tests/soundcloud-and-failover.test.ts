import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoadType, type Track as RawTrack } from "shoukaku";
import { MediaStore } from "../packages/engine/media.js";
import { SoundCloudClient } from "../packages/engine/soundcloud.js";
import { Resolver } from "../packages/engine/providers.js";
import { MusicPlatform, type Audio } from "../packages/core/platform.js";
import { Store } from "../packages/core/store.js";
import { memoryRedisClient, Transient } from "../packages/core/transient.js";
import { defaults } from "../packages/core/settings.js";
import type { Actor } from "../packages/core/contracts.js";

function sampleLocalRaw(lengthMs = 195_454): RawTrack {
  return {
    encoded: "AQAA-local-m4a-encoded",
    info: {
      identifier: "/media/sc-test.m4a",
      isSeekable: true,
      author: "Unknown artist",
      length: lengthMs,
      isStream: false,
      position: 0,
      title: "Unknown title",
      sourceName: "local",
    },
    pluginInfo: {},
  };
}

describe("SoundCloud direct resolver, HLS cache, and playback failover", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const d of tempDirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  it("scrapes and rotates SoundCloud client_id, skips SNIP previews, and remuxes HLS audio into MediaStore cache", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "sonata-sc-test-"));
    tempDirs.push(dir);
    const remuxCalls: [string, string][] = [];
    const media = new MediaStore({
      directory: dir,
      nodeDirectory: "/media",
      maxBytes: 1024 * 1024,
      maxDiskBytes: 4 * 1024 * 1024,
      remux: async (src, dst) => {
        remuxCalls.push([src, dst]);
        await writeFile(dst, Buffer.alloc(2048, 0xaa));
      },
    });

    let cidVersion = 1;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://soundcloud.com/discover") {
        return new Response(
          `<script src="https://a-v2.sndcdn.com/assets/app-v${cidVersion}.js"></script>`,
          { status: 200 },
        );
      }
      if (url === `https://a-v2.sndcdn.com/assets/app-v${cidVersion}.js`) {
        const cid =
          cidVersion === 1
            ? "OldClientId12345678901234"
            : "FreshClientId987654321098";
        return new Response(`e.exports={client_id:"${cid}"}`, { status: 200 });
      }
      if (url.includes("api-v2.soundcloud.com/search/tracks")) {
        if (url.includes("OldClientId12345678901234")) {
          cidVersion = 2;
          return new Response("unauthorized", { status: 401 });
        }
        return new Response(
          JSON.stringify({
            collection: [
              {
                id: 100,
                title: "Nafrat (Preview)",
                duration: 30000,
                policy: "SNIP",
                permalink_url: "https://soundcloud.com/a/nafrat-preview",
                user: { username: "Darshan" },
                media: {
                  transcodings: [
                    {
                      url: "https://api-v2.soundcloud.com/media/sc:100/stream/hls",
                      format: { protocol: "hls", mime_type: "audio/mpeg" },
                    },
                  ],
                },
              },
              {
                id: 202,
                title: "Nafrat",
                duration: 195454,
                policy: "ALLOW",
                permalink_url: "https://soundcloud.com/darshan/nafrat",
                artwork_url: "https://i1.sndcdn.com/art-large.jpg",
                user: { username: "Darshan Raval" },
                media: {
                  transcodings: [
                    {
                      url: "https://api-v2.soundcloud.com/media/soundcloud:tracks:202/stream/hls",
                      format: {
                        protocol: "hls",
                        mime_type: 'audio/mp4; codecs="mp4a.40.2"',
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("api-v2.soundcloud.com/media/soundcloud:tracks:202")) {
        return new Response(
          JSON.stringify({
            url: "https://playback.media-streaming.soundcloud.cloud/track202/index.m3u8",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/index.m3u8")) {
        return new Response(
          [
            "#EXTM3U",
            '#EXT-X-MAP:URI="https://playback.media-streaming.soundcloud.cloud/track202/init.mp4"',
            "https://playback.media-streaming.soundcloud.cloud/track202/seg0.m4s",
          ].join("\n"),
          { status: 200 },
        );
      }
      if (url.endsWith("/init.mp4") || url.endsWith("/seg0.m4s")) {
        return new Response(Buffer.alloc(1024, 1), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const sc = new SoundCloudClient({
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const tracks = await sc.search("nafrat", 5);
    expect(tracks).toHaveLength(1);
    expect(tracks[0]).toMatchObject({
      id: 202,
      title: "Nafrat",
      artist: "Darshan Raval",
      artwork: "https://i1.sndcdn.com/art-t500x500.jpg",
    });

    const resolver = new Resolver(
      () => [
        {
          name: "primary",
          available: ["soundcloud", "local", "youtube"],
          resolve: vi.fn(async (id: string) => {
            if (id.startsWith("scsearch:")) {
              return { loadType: LoadType.ERROR as const, data: {} as never };
            }
            if (id.startsWith("/media/sc-")) {
              return {
                loadType: LoadType.TRACK as const,
                data: sampleLocalRaw(),
              };
            }
            return { loadType: LoadType.EMPTY as const, data: {} };
          }),
        },
      ],
      ["soundcloud"],
      media,
      undefined,
      undefined,
      undefined,
      sc,
    );

    // metadataOnly (/search) returns metadata without calling acquire/remux
    const searchOnly = await resolver.search(
      "nafrat",
      "u1",
      ["soundcloud"],
      undefined,
      true,
    );
    expect(searchOnly).toHaveLength(1);
    expect(searchOnly[0]?.url).toBe("https://soundcloud.com/darshan/nafrat");
    expect(remuxCalls).toHaveLength(0);

    // play acquires & remuxes once, and preserves SoundCloud title/artist/source
    const played = await resolver.search("nafrat", "u1", ["soundcloud"]);
    expect(played).toHaveLength(1);
    expect(played[0]).toMatchObject({
      title: "Nafrat",
      artist: "Darshan Raval",
      source: "soundcloud",
      durationMs: 195454,
      url: "https://soundcloud.com/darshan/nafrat",
    });
    expect(remuxCalls).toHaveLength(1);

    // Subsequent call after Resolver cache eviction still hits MediaStore disk cache cleanly without re-remuxing
    const directHit = await sc.acquireTrackAudio(tracks[0]!, media);
    expect(directHit).toMatch(/^\/media\/sc-[a-f\d]{64}\.m4a$/);
    expect(remuxCalls).toHaveLength(1);
  });

  it("recovers from failed YouTube playback via alternate playable source and sends notice when exhausted", async () => {
    const guilds = new Map<
      string,
      {
        settings?: unknown;
        session?: { document: unknown; revision: number; active: boolean };
      }
    >();
    const receipts = new Set<string>();
    const db = {
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async () => []),
      $transaction: vi.fn(async (arg: unknown) =>
        typeof arg === "function"
          ? (arg as (tx: unknown) => Promise<unknown>)(db)
          : Promise.all(arg as Promise<unknown>[]),
      ),
      guild: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          const g = guilds.get(where.id);
          return g
            ? {
                id: where.id,
                settings: g.settings ? { values: g.settings } : null,
                session: g.session ?? null,
              }
            : null;
        }),
        upsert: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (!guilds.has(where.id)) guilds.set(where.id, {});
          return { id: where.id };
        }),
        deleteMany: vi.fn(async () => {}),
      },
      playerSession: {
        upsert: vi.fn(
          async ({
            where,
            create,
            update,
          }: {
            where: { guildId: string };
            create: { document: unknown; active: boolean };
            update: { document: unknown; active: boolean };
          }) => {
            const g = guilds.get(where.guildId) ?? {};
            const rev = (g.session?.revision ?? 0) + 1;
            g.session = {
              document: g.session ? update.document : create.document,
              active: g.session ? update.active : create.active,
              revision: rev,
            };
            guilds.set(where.guildId, g);
          },
        ),
        findMany: vi.fn(async () => []),
      },
      controlPanel: { findUnique: vi.fn(async () => null) },
      auditLog: { create: vi.fn(async () => ({})) },
      track: { createMany: vi.fn(async () => {}) },
      listen: { create: vi.fn(async () => {}) },
      user: { findUnique: vi.fn(async () => null) },
      receipt: {
        createMany: vi.fn(async ({ data }: { data: { id: string }[] }) => {
          let count = 0;
          for (const d of data) {
            if (!receipts.has(d.id)) {
              receipts.add(d.id);
              count++;
            }
          }
          return { count };
        }),
      },
    };

    const store = new Store(db as never, {
      ...defaults,
      cooldownSeconds: 0,
      searchSources: ["ytmusic", "soundcloud"],
    });
    const redis = memoryRedisClient();
    await redis.connect();
    const cache = new Transient(redis);

    let failMode: "recover" | "none" = "recover";
    const notices: string[] = [];
    const syncCalls: string[] = [];

    const audio: Audio = {
      search: vi.fn(async (q: string, req: string, srcs?: string[]) => {
        if (srcs?.includes("soundcloud") && !srcs.includes("ytmusic")) {
          if (failMode === "none") return [];
          return [
            {
              id: randomUUID(),
              encoded: "sc-encoded-ok",
              title: "Nafrat",
              artist: "Darshan Raval",
              durationMs: 195_000,
              requestedBy: req,
              source: "soundcloud",
              isStream: false,
              seekable: true,
              explicit: false,
            },
          ];
        }
        return [
          {
            id: randomUUID(),
            encoded: "yt-encoded-blocked",
            title: q,
            artist: "Darshan Raval",
            durationMs: 195_000,
            requestedBy: req,
            source: "youtube",
            isStream: false,
            seekable: true,
            explicit: false,
          },
        ];
      }),
      recommend: async () => null,
      sync: vi.fn(async (_id, state) => {
        if (state.current) syncCalls.push(state.current.source);
      }),
      nodes: () => [
        {
          name: "primary",
          ready: true,
          players: 0,
          latencyMs: 10,
          draining: false,
        },
      ],
    };

    const platform = new MusicPlatform(store, cache, audio, {
      owners: [],
      owns: () => true,
      log: () => {},
      shutdown: () => {},
      lyrics: {},
      onPlaybackNotice: async (_g, _vc, _fb, msg) => {
        notices.push(msg);
      },
    });

    const actor: Actor = {
      id: "111111111111111111",
      admin: false,
      manageGuild: false,
      roles: [],
      voiceChannelId: "vc-1",
      listeners: 1,
    };

    await platform.execute(
      "g-1",
      actor,
      "play",
      { query: "Nafrat" },
      randomUUID(),
    );
    const ytTrack = (await platform.read("g-1")).state.current!;
    expect(ytTrack.source).toBe("youtube");

    // Simulate Lavalink failing to stream the blocked YouTube track immediately after start
    await platform.ended(
      "g-1",
      ytTrack.id,
      "failed",
      "Sign in to confirm you're not a bot",
    );
    await new Promise((r) => setTimeout(r, 40));

    const recovered = (await platform.read("g-1")).state.current!;
    expect(recovered.source).toBe("soundcloud");
    expect(recovered.encoded).toBe("sc-encoded-ok");
    expect(syncCalls).toEqual(["youtube", "soundcloud"]);
    expect(notices).toHaveLength(0);

    // When fallback also has no match, emit clear user-visible playback notice
    failMode = "none";
    await platform.execute(
      "g-2",
      actor,
      "play",
      { query: "Obscure Track" },
      randomUUID(),
    );
    const g2Track = (await platform.read("g-2")).state.current!;
    await platform.ended("g-2", g2Track.id, "failed", "Login required");
    await new Promise((r) => setTimeout(r, 40));

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Playback failed");

    await platform.close();
    await redis.close();
  });
});
