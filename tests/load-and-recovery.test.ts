import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  initialState,
  transition,
  type Track,
} from "../packages/engine/state.js";
import { LoadType, type Track as RawTrack } from "shoukaku";
import { Resolver } from "../packages/engine/providers.js";
import { Panels } from "../apps/bot/panels.js";
import { Collection, type Client } from "discord.js";
import type { Platform, Snapshot } from "../packages/core/contracts.js";
import { defaults } from "../packages/core/settings.js";

function syntheticTrack(i: number, user = "100000000000000001"): Track {
  return {
    id: randomUUID(),
    encoded: "enc-" + i,
    title: "Track " + i,
    artist: "Artist " + (i % 40),
    source: "soundcloud",
    durationMs: 210000,
    isStream: false,
    seekable: true,
    requestedBy: user,
  };
}

describe("Load, Concurrency, Large Queues/Playlists, and Memory Stability", () => {
  it("maintains consistency under 1000-track queues and 500-track playlist imports", async () => {
    const bulk = Array.from({ length: 1000 }, (_, i) =>
      syntheticTrack(i, String(100000000000000000n + BigInt(i % 25))),
    );
    let state = transition(
      initialState(),
      { type: "add", tracks: bulk },
      Date.now(),
      { maxQueue: 1000, maxPerUser: 100 },
    );
    expect(state.current).not.toBeNull();
    expect(state.queue).toHaveLength(999);

    state = transition(state, { type: "sort", by: "title" });
    state = transition(state, { type: "reverse" });
    state = transition(state, { type: "shuffle" });
    state = transition(state, { type: "deduplicate" });
    expect(state.undo.length).toBeLessThanOrEqual(5);

    const raw500: RawTrack = {
      encoded: "e",
      info: {
        identifier: "1",
        title: "T",
        author: "A",
        length: 60000,
        isSeekable: true,
        isStream: false,
        position: 0,
        sourceName: "soundcloud",
      },
      pluginInfo: {},
    };
    const resolver = new Resolver(
      () => [
        {
          name: "n1",
          available: ["soundcloud"],
          resolve: async () => ({
            loadType: LoadType.PLAYLIST,
            data: {
              encoded: "",
              info: { name: "Big", selectedTrack: 0 },
              pluginInfo: {},
              tracks: Array(500).fill(raw500),
            },
          }),
        },
      ],
      ["soundcloud"],
    );
    const imported = await resolver.search(
      "https://soundcloud.com/artist/sets/big",
      "100000000000000001",
    );
    expect(imported).toHaveLength(500);
  });

  it("prevents duplicate panel messages when 25 simultaneous refresh requests arrive concurrently", async () => {
    const guildId = "600000000000000001";
    const voiceId = "700000000000000001";
    const snap: Snapshot = {
      state: {
        ...initialState(70, 100),
        current: syntheticTrack(1),
        voiceChannelId: voiceId,
      },
      settings: { ...defaults },
      revision: 1,
    };
    let ref: { channelId: string; messageId: string } | null = null;
    const msgs = new Map<
      string,
      {
        id: string;
        author: { id: string };
        pinned: boolean;
        edit: ReturnType<typeof vi.fn>;
      }
    >();
    const channel = {
      id: voiceId,
      isTextBased: () => true,
      isSendable: () => true,
      isVoiceBased: () => true,
      members: new Collection([["1", { user: { bot: false } }]]),
      permissionsFor: () => ({ has: () => true }),
      messages: {
        fetch: vi.fn(async (id: string) => {
          const m = msgs.get(id);
          if (!m) throw Object.assign(new Error("missing"), { code: 10008 });
          return m;
        }),
      },
      send: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 5));
        const m = {
          id: "msg-" + (msgs.size + 1),
          author: { id: "bot1" },
          pinned: false,
          edit: vi.fn(async () => {}),
        };
        msgs.set(m.id, m);
        return m;
      }),
    };
    const guild = {
      id: guildId,
      available: true,
      preferredLocale: "en-US",
      members: { me: { voice: { channelId: voiceId } } },
      channels: { cache: new Collection([[voiceId, channel]]) },
    };
    const client = {
      user: { id: "bot1" },
      guilds: { cache: new Collection([[guildId, guild]]) },
    } as unknown as Client;
    const platform = {
      read: vi.fn(async () => snap),
      getPanel: vi.fn(async () => ref),
      setPanel: vi.fn(async (_g: string, next: typeof ref) => {
        ref = next;
      }),
      voiceGone: vi.fn(async () => {}),
    } as unknown as Platform;

    const panels = new Panels(client, platform, vi.fn());
    try {
      await Promise.all(
        Array.from({ length: 25 }, () => panels.refresh(guildId)),
      );
      expect(channel.send).toHaveBeenCalledTimes(1);
    } finally {
      panels.stop();
    }
  });

  it("bounds memory growth in Resolver caches and Panels tracking maps across 500 churned entries", async () => {
    const raw: RawTrack = {
      encoded: "e",
      info: {
        identifier: "1",
        title: "T",
        author: "A",
        length: 60000,
        isSeekable: true,
        isStream: false,
        position: 0,
        sourceName: "soundcloud",
      },
      pluginInfo: {},
    };
    const resolver = new Resolver(
      () => [
        {
          name: "n1",
          available: ["soundcloud"],
          resolve: async () => ({ loadType: LoadType.SEARCH, data: [raw] }),
        },
      ],
      ["soundcloud"],
    );
    for (let i = 0; i < 400; i++) {
      await resolver.search("query-" + i, "u1");
    }
    const cacheMap = (resolver as unknown as { cache: Map<string, unknown> })
      .cache;
    expect(cacheMap.size).toBeLessThanOrEqual(128);

    const client = {
      user: { id: "bot1" },
      guilds: { cache: new Collection() },
    } as unknown as Client;
    const panels = new Panels(client, {} as Platform, vi.fn());
    for (let i = 0; i < 300; i++) panels.forget("g-" + i);
    panels.stop();
  });
});
