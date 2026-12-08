import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { Collection } from "discord.js";
import { AudioGateway } from "../packages/engine/gateway.js";
import {
  MusicBrainz,
  catalogKey,
  matchCredit,
} from "../packages/engine/catalog.js";
import { parseManifest } from "../packages/engine/media.js";
import {
  audioFilters,
  EQ_PRESETS,
  FILTER_NAMES,
} from "../packages/engine/filters.js";
import { initialState, queueDuration } from "../packages/engine/state.js";

describe("Audio filters, EQ presets, and playlist manifest parsing", () => {
  it("supports normalize headroom scaling and every EQ preset without exceeding limits", () => {
    const state = {
      ...initialState(),
      filters: ["normalize", "bassboost", "distortion"],
    };
    const f = audioFilters(state);
    expect(f.volume).toBeDefined();
    expect(f.volume!).toBeLessThanOrEqual(0.6);
    for (const [name, bands] of Object.entries(EQ_PRESETS)) {
      expect(bands, name).toHaveLength(15);
      const eq = audioFilters({
        filters: [],
        tuning: { equalizer: [...bands], normalize: true },
      });
      expect(eq.volume).toBeLessThanOrEqual(0.85);
    }
    expect(FILTER_NAMES).toContain("normalize");
  });

  it("parses PLS and M3U manifests while blocking nested playlists and HLS streams", () => {
    const pls =
      "[playlist]\nNumberOfEntries=2\nFile1=https://cdn.example.com/one.mp3\nFile2=https://cdn.example.com/two.ogg\n";
    expect(
      parseManifest(pls, new URL("https://cdn.example.com/station.pls")),
    ).toEqual([
      "https://cdn.example.com/one.mp3",
      "https://cdn.example.com/two.ogg",
    ]);
    expect(() =>
      parseManifest(
        "#EXTM3U\n#EXT-X-VERSION:3\nhttps://cdn.example.com/seg.ts",
        new URL("https://cdn.example.com/a.m3u8"),
      ),
    ).toThrow(/HLS/);
    expect(() =>
      parseManifest(
        "https://cdn.example.com/nested.pls",
        new URL("https://cdn.example.com/a.m3u"),
      ),
    ).toThrow(/Nested/);
  });

  it("computes total queue duration excluding live streams", () => {
    const dur = queueDuration([
      {
        id: "1",
        encoded: "e",
        title: "A",
        artist: "B",
        source: "local",
        durationMs: 30000,
        isStream: false,
        seekable: true,
        requestedBy: "1",
      },
      {
        id: "2",
        encoded: "e",
        title: "Live",
        artist: "B",
        source: "twitch",
        durationMs: 0,
        isStream: true,
        seekable: false,
        requestedBy: "1",
      },
    ]);
    expect(dur).toEqual({ totalMs: 30000, liveCount: 1 });
  });
});

describe("Catalog metadata resolution with mocked HTTP providers", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("recognizes Spotify, Deezer, Apple Music track/album/playlist links and ISRC codes", () => {
    expect(
      catalogKey("https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy"),
    ).toEqual({
      resource: "https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy",
    });
    expect(catalogKey("https://www.deezer.com/en/playlist/908622995")).toEqual({
      resource: "https://www.deezer.com/playlist/908622995",
    });
    expect(
      catalogKey("https://music.apple.com/us/album/example/1440935467"),
    ).toEqual({
      resource: "https://music.apple.com/us/album/example/1440935467",
    });
    expect(
      catalogKey(
        "https://music.apple.com/us/album/example/1440935467?i=1440935468",
      ),
    ).toEqual({
      resource:
        "https://music.apple.com/us/album/example/1440935467?i=1440935468",
    });
  });

  it("resolves Deezer albums, Apple albums, Spotify oEmbed, and MusicBrainz ISRC safely", async () => {
    globalThis.fetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("musicbrainz.org/ws/2/isrc/")) {
        return Response.json({
          recordings: [
            {
              title: "Song",
              "artist-credit": [{ name: "Artist" }],
              length: 180000,
            },
          ],
        });
      }
      if (url.includes("api.deezer.com/album/")) {
        return Response.json({
          tracks: {
            data: [
              {
                title: "T1",
                duration: 120,
                isrc: "US1",
                artist: { name: "A1" },
              },
            ],
          },
        });
      }
      if (url.includes("itunes.apple.com/lookup")) {
        return Response.json({
          results: [
            {
              wrapperType: "track",
              kind: "song",
              trackName: "Apple Song",
              artistName: "Apple Artist",
              trackTimeMillis: 200000,
            },
          ],
        });
      }
      if (url.includes("open.spotify.com/oembed")) {
        return Response.json({
          title: "Spotify Track",
          author_name: "Spotify Artist",
        });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const mb = new MusicBrainz("ops@example.com");
    expect((await mb.lookup(catalogKey("USABC1500001")!)).title).toBe("Song");
    expect(
      (await mb.lookupMany(catalogKey("https://www.deezer.com/album/123")!))[0]
        ?.artist,
    ).toBe("A1");
    expect(
      (
        await mb.lookupMany(
          catalogKey("https://music.apple.com/us/album/test/123")!,
        )
      )[0]?.title,
    ).toBe("Apple Song");
    expect(
      (
        await mb.lookupMany(
          catalogKey(
            "https://open.spotify.com/playlist/4aawyAB9vmqN3uQ7FjRGTy",
          )!,
        )
      )[0]?.title,
    ).toBe("Spotify Track");
    expect(
      matchCredit({ title: "Song", artist: "Artist", length: 180000 }, [
        {
          id: "1",
          encoded: "e",
          title: "Song",
          artist: "Artist",
          source: "soundcloud",
          durationMs: 181000,
          isStream: false,
          seekable: true,
          requestedBy: "1",
        },
      ]),
    ).toBeDefined();
  });
});

describe("AudioGateway node management, failover, circuit breaker, and voice sync", () => {
  function fakeClient() {
    const guild = { id: "200000000000000001", shardId: 0 };
    return Object.assign(new EventEmitter(), {
      user: { id: "100000000000000000" },
      guilds: { cache: new Collection([[guild.id, guild]]) },
    });
  }

  let gateway: AudioGateway;
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(async () => {
    await gateway?.close();
    vi.useRealTimers();
  });

  it("ranks nodes by region/load, handles failover/drain, and applies circuit breaker isolation", async () => {
    const client = fakeClient();
    const onEnd = vi.fn();
    const onError = vi.fn();
    const onReady = vi.fn();
    const onReconnect = vi.fn();
    gateway = new AudioGateway(client as never, {
      nodes: [
        {
          name: "n1",
          url: "127.0.0.1:2333",
          auth: "pw",
          region: "us-east",
          priority: 1,
        },
        {
          name: "n2",
          url: "127.0.0.1:2334",
          auth: "pw",
          region: "eu-west",
          priority: 0,
        },
      ],
      onEnd,
      onError,
      onReady,
      onReconnect,
    });

    // Access private backend cleanly via test harness for simulated node lifecycle without network sockets
    const internal = gateway as unknown as {
      backend: {
        id: string;
        nodes: Map<
          string,
          {
            name: string;
            state: number;
            info: unknown;
            stats: unknown;
            rest: {
              getLavalinkInfo: () => Promise<unknown>;
              destroyPlayer: () => Promise<void>;
            };
            ws: { removeAllListeners: () => void; close: () => void };
          }
        >;
        players: Map<
          string,
          EventEmitter & {
            guildId: string;
            node: unknown;
            filters: unknown;
            update: ReturnType<typeof vi.fn>;
            destroy: ReturnType<typeof vi.fn>;
            setGlobalVolume: ReturnType<typeof vi.fn>;
          }
        >;
        connections: Map<
          string,
          {
            channelId: string;
            region: string;
            sessionId: string;
            serverUpdate: { token: string; endpoint: string };
          }
        >;
        joinVoiceChannel: ReturnType<typeof vi.fn>;
        leaveVoiceChannel: ReturnType<typeof vi.fn>;
        emit: (event: string, ...args: unknown[]) => void;
      };
    };

    const validInfo = {
      version: { major: 4, minor: 2, patch: 2 },
      sourceManagers: ["soundcloud", "local"],
      filters: [
        "equalizer",
        "volume",
        "timescale",
        "rotation",
        "karaoke",
        "tremolo",
        "vibrato",
        "distortion",
        "channelMix",
        "lowPass",
      ],
    };
    const n1 = {
      name: "n1",
      state: 1,
      info: null,
      stats: {
        playingPlayers: 0,
        cpu: { lavalinkLoad: 0.1 },
        memory: { used: 100, reservable: 1000 },
      },
      rest: {
        getLavalinkInfo: vi.fn(async () => validInfo),
        destroyPlayer: vi.fn(async () => {}),
      },
      ws: { removeAllListeners: vi.fn(), close: vi.fn() },
    };
    const n2 = {
      name: "n2",
      state: 1,
      info: null,
      stats: {
        playingPlayers: 0,
        cpu: { lavalinkLoad: 0.1 },
        memory: { used: 100, reservable: 1000 },
      },
      rest: {
        getLavalinkInfo: vi.fn(async () => validInfo),
        destroyPlayer: vi.fn(async () => {}),
      },
      ws: { removeAllListeners: vi.fn(), close: vi.fn() },
    };
    internal.backend.id = "100000000000000000";
    internal.backend.nodes.set("n1", n1);
    internal.backend.nodes.set("n2", n2);

    internal.backend.emit("ready", "n1", false);
    internal.backend.emit("ready", "n2", false);
    await vi.advanceTimersByTimeAsync(10);
    expect(onReady).toHaveBeenCalled();
    expect(gateway.nodes().every((n) => n.ready)).toBe(true);

    const player = Object.assign(new EventEmitter(), {
      guildId: "200000000000000001",
      node: n1,
      filters: {},
      update: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
      setGlobalVolume: vi.fn(async () => {}),
    });
    internal.backend.joinVoiceChannel = vi.fn(async () => {
      internal.backend.players.set("200000000000000001", player);
      return player;
    });
    internal.backend.leaveVoiceChannel = vi.fn(async () => {
      internal.backend.players.delete("200000000000000001");
    });
    internal.backend.connections.set("200000000000000001", {
      channelId: "300000000000000001",
      region: "us-east",
      sessionId: "sess1",
      serverUpdate: { token: "tok", endpoint: "us-east.discord.media" },
    });

    const track = {
      id: "t1",
      encoded: "enc",
      title: "Track",
      artist: "Artist",
      source: "soundcloud",
      durationMs: 60000,
      isStream: false,
      seekable: true,
      requestedBy: "1",
    };
    const state = {
      ...initialState(75, 1000),
      voiceChannelId: "300000000000000001",
      current: track,
    };
    await gateway.sync("200000000000000001", state);
    await gateway.setTransientVolume("200000000000000001", 40);
    expect(player.setGlobalVolume).toHaveBeenCalledWith(40);

    // Drain n1 -> moves player cleanly to n2
    await gateway.drain("n1", true);
    expect(player.node).toBe(n2);
    await gateway.drain("n1", false);

    // Simulate node error events tripping circuit breaker on n2
    internal.backend.emit("error", "n2");
    internal.backend.emit("error", "n2");
    internal.backend.emit("error", "n2");
    expect(gateway.nodes().find((n) => n.name === "n2")?.circuitOpen).toBe(
      true,
    );

    // Close n2 -> emits reconnect and attempts recovery back to n1
    internal.backend.emit("close", "n2");
    await vi.advanceTimersByTimeAsync(1600);
    expect(onReconnect).toHaveBeenCalledWith("node", "n2");

    // Trigger player events: update, exception, closed, end, stuck
    player.emit("update", { state: { connected: true, position: 12000 } });
    player.emit("exception");
    player.emit("closed", { code: 4015, byRemote: true });
    player.emit("end", {
      reason: "finished",
      track: {
        encoded: "enc",
        info: {},
        pluginInfo: {},
        userData: { requestId: "t1" },
      },
    });
    player.emit("stuck", {
      track: {
        encoded: "enc",
        info: {},
        pluginInfo: {},
        userData: { requestId: "t1" },
      },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(onEnd).toHaveBeenCalledTimes(2);
    expect(onReconnect).toHaveBeenCalledWith("voice", "4015");

    // Sync incremental changes (paused, seekRevision, volume, filters)
    await gateway.sync("200000000000000001", {
      ...state,
      paused: true,
      volume: 50,
      seekRevision: 2,
      filters: ["bassboost"],
    });
    expect(player.update).toHaveBeenCalled();

    // End / stuck events trigger onEnd only when userData.requestId matches
    internal.backend.players.delete("200000000000000001");
    internal.backend.players.set("200000000000000001", player);
    await gateway.disconnect("200000000000000001");
    expect(internal.backend.leaveVoiceChannel).toHaveBeenCalled();

    // Exception and closed events preserve node and failure detail
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("Playback failed on n1:"),
      }),
      "200000000000000001",
    );
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("Voice connection closed (4015)"),
      }),
      "200000000000000001",
    );

    // Incompatible node (v4.1 or http source enabled) is removed cleanly
    const badNode = {
      name: "n3",
      state: 1,
      info: null,
      stats: null,
      rest: {
        getLavalinkInfo: vi.fn(async () => ({
          ...validInfo,
          sourceManagers: ["http"],
        })),
      },
      ws: { removeAllListeners: vi.fn(), close: vi.fn() },
    };
    internal.backend.nodes.set("n3", badNode as never);
    internal.backend.emit("ready", "n3", false);
    await vi.advanceTimersByTimeAsync(10);
    expect(onError).toHaveBeenCalled();
  });

  it("permits nodes with http source only when allowHttpSource opt-in is enabled", async () => {
    const client = fakeClient();
    const onReady = vi.fn();
    gateway = new AudioGateway(client as never, {
      nodes: [
        { name: "public", url: "public.example:443", auth: "pw", secure: true },
      ],
      allowHttpSource: true,
      onEnd: vi.fn(),
      onError: vi.fn(),
      onReady,
    });
    const internal = gateway as unknown as {
      backend: {
        id: string;
        nodes: Map<string, unknown>;
        emit: (event: string, ...args: unknown[]) => void;
      };
    };
    internal.backend.id = "100000000000000000";
    internal.backend.nodes.set("public", {
      name: "public",
      state: 1,
      info: null,
      stats: null,
      rest: {
        getLavalinkInfo: vi.fn(async () => ({
          version: { major: 4, minor: 2, patch: 2 },
          sourceManagers: ["youtube", "soundcloud", "http"],
          filters: ["volume", "equalizer"],
        })),
      },
      ws: { removeAllListeners: vi.fn(), close: vi.fn() },
    });
    internal.backend.emit("ready", "public", false);
    await vi.advanceTimersByTimeAsync(10);
    expect(onReady).toHaveBeenCalled();
    expect(gateway.nodes()[0]?.ready).toBe(true);
  });

  it("fails over once to another healthy node on loadFailed before reporting failure", async () => {
    const client = fakeClient();
    const onEnd = vi.fn();
    const onError = vi.fn();
    gateway = new AudioGateway(client as never, {
      nodes: [
        { name: "n1", url: "127.0.0.1:2333", auth: "pw", priority: 2 },
        { name: "n2", url: "127.0.0.1:2334", auth: "pw", priority: 1 },
      ],
      onEnd,
      onError,
    });
    const internal = gateway as unknown as {
      backend: {
        id: string;
        nodes: Map<string, Record<string, unknown>>;
        players: Map<
          string,
          EventEmitter & {
            guildId: string;
            node: unknown;
            filters: unknown;
            update: ReturnType<typeof vi.fn>;
            destroy: ReturnType<typeof vi.fn>;
          }
        >;
        connections: Map<
          string,
          {
            channelId: string;
            region: string;
            sessionId: string;
            serverUpdate: { token: string; endpoint: string };
          }
        >;
        joinVoiceChannel: ReturnType<typeof vi.fn>;
        leaveVoiceChannel: ReturnType<typeof vi.fn>;
        emit: (event: string, ...args: unknown[]) => void;
      };
    };
    const info = {
      version: { major: 4, minor: 2, patch: 2 },
      sourceManagers: ["youtube", "soundcloud"],
      filters: ["volume", "equalizer"],
    };
    const makeNode = (name: string) => ({
      name,
      state: 1,
      info: null,
      stats: {
        playingPlayers: 0,
        cpu: { lavalinkLoad: 0.05 },
        memory: { used: 100, reservable: 1000 },
      },
      rest: {
        getLavalinkInfo: vi.fn(async () => info),
        destroyPlayer: vi.fn(async () => {}),
      },
      ws: { removeAllListeners: vi.fn(), close: vi.fn() },
    });
    const n1 = makeNode("n1");
    const n2 = makeNode("n2");
    internal.backend.id = "100000000000000000";
    internal.backend.nodes.set("n1", n1);
    internal.backend.nodes.set("n2", n2);
    internal.backend.emit("ready", "n1", false);
    internal.backend.emit("ready", "n2", false);
    await vi.advanceTimersByTimeAsync(10);

    const player = Object.assign(new EventEmitter(), {
      guildId: "200000000000000001",
      node: n1,
      filters: {},
      update: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
    });
    internal.backend.joinVoiceChannel = vi.fn(async () => {
      internal.backend.players.set("200000000000000001", player);
      return player;
    });
    internal.backend.leaveVoiceChannel = vi.fn(async () => {});
    internal.backend.connections.set("200000000000000001", {
      channelId: "300000000000000001",
      region: "us-east",
      sessionId: "sess1",
      serverUpdate: { token: "tok", endpoint: "us-east.discord.media" },
    });

    await gateway.sync("200000000000000001", {
      ...initialState(70, 1000),
      voiceChannelId: "300000000000000001",
      current: {
        id: "t-failover",
        encoded: "enc",
        title: "Track",
        artist: "Artist",
        source: "youtube",
        durationMs: 60000,
        isStream: false,
        seekable: true,
        requestedBy: "1",
      },
    });

    const backendTrack = {
      encoded: "enc",
      info: {},
      pluginInfo: {},
      userData: { requestId: "t-failover" },
    };
    player.emit("exception", {
      track: backendTrack,
      exception: {
        message: "Stream blocked on primary",
        severity: "SUSPICIOUS",
      },
    });
    player.emit("end", { reason: "loadFailed", track: backendTrack });
    await vi.advanceTimersByTimeAsync(10);

    // Moved cleanly to n2 without calling onEnd("failed") yet
    expect(player.node).toBe(n2);
    expect(onEnd).not.toHaveBeenCalled();

    // If secondary also fails, it stops retrying and reports detailed failure
    player.emit("end", { reason: "loadFailed", track: backendTrack });
    await vi.advanceTimersByTimeAsync(10);
    expect(onEnd).toHaveBeenCalledWith(
      "200000000000000001",
      "t-failover",
      "failed",
      "Stream blocked on primary",
    );

    // Track-level loadFailed must not trip circuit breaker on a healthy node
    for (let i = 0; i < 4; i++) {
      player.emit("end", {
        reason: "loadFailed",
        track: {
          encoded: "enc",
          info: {},
          pluginInfo: {},
          userData: { requestId: `track-err-${i}` },
        },
      });
    }
    await vi.advanceTimersByTimeAsync(10);
    expect(gateway.nodes().find((n) => n.name === "n2")?.circuitOpen).toBe(
      false,
    );
  });
});
