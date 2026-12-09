import { describe, it, expect, vi } from "vitest";
import { LoadType, type Track as RawTrack } from "shoukaku";
import {
  Resolver,
  providerRoute,
  rankSearchTracks,
} from "../packages/engine/providers.js";
import {
  audioExtension,
  checkedUrl,
  publicAddress,
} from "../packages/engine/media.js";
import {
  MusicBrainz,
  catalogKey,
  matchCredit,
} from "../packages/engine/catalog.js";

const raw: RawTrack = {
  encoded: "encoded",
  info: {
    identifier: "id",
    title: "Title",
    author: "Artist",
    length: 1000,
    isSeekable: true,
    isStream: false,
    position: 0,
    sourceName: "soundcloud",
    uri: "https://soundcloud.com/a/b",
  },
  pluginInfo: { albumName: "Album", isExplicit: false },
};
describe("provider routing and downstream boundary", () => {
  it("uses canonical provider URLs and drops user-controlled query parameters", () => {
    expect(providerRoute("https://youtu.be/abcdefghijk?x=1")?.identifier).toBe(
      "https://www.youtube.com/watch?v=abcdefghijk",
    );
    expect(
      providerRoute("https://soundcloud.com/artist/sets/demo?junk=1")
        ?.identifier,
    ).toBe("https://soundcloud.com/artist/sets/demo");
    expect(
      providerRoute("https://music.youtube.com/playlist?list=PLabcdefghijk")
        ?.source,
    ).toBe("youtube");
    expect(
      providerRoute("https://artist.bandcamp.com/album/test")?.source,
    ).toBe("bandcamp");
    expect(providerRoute("https://twitch.tv/artist")?.source).toBe("twitch");
    expect(() => providerRoute("https://youtube.com/redirect")).toThrow();
    expect(() => providerRoute("https://open.spotify.com/album/no")).toThrow();
    expect(() => providerRoute("https://soundcloud.com/")).toThrow();
    expect(providerRoute("https://media.example.com/test.mp3")).toBeUndefined();
  });
  it("rejects unsupported transports, literal IPs, credentials and restricted address space", () => {
    for (const input of [
      "file:///tmp/music",
      "http://music.example.com/a.mp3",
      "https://127.0.0.1/x",
      "https://2130706433/x",
      "https://[::1]/x",
      "https://u:p@media.example.com/x",
      "https://music.internal/a",
      "https://media.example.com:8443/x",
      "data:test",
    ])
      expect(() => checkedUrl(input)).toThrow();
    for (const ip of [
      "0.0.0.0",
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "172.16.0.2",
      "192.168.1.1",
      "100.64.0.1",
      "224.0.0.1",
      "::1",
      "fc00::1",
      "::ffff:127.0.0.1",
      "2001:db8::1",
      "2002::1",
      "64:ff9b::1",
      "garbage",
    ])
      expect(publicAddress(ip), ip).toBe(false);
    expect(publicAddress("1.1.1.1")).toBe(true);
    expect(publicAddress("2606:4700:4700::1111")).toBe(true);
  });
  it("uses container magic and rejects playlists and HTML", () => {
    const examples = [
      ["fLaCxxxxxxxx", "flac"],
      ["RIFFxxxxWAVE", "wav"],
      ["OggSxxxxxxxx", "ogg"],
      ["xxxxftypM4A ", "m4a"],
      ["ID3xxxxxxxxx", "mp3"],
    ];
    for (const [prefix, ext] of examples)
      expect(audioExtension(Buffer.from(prefix!))).toBe(ext);
    expect(
      audioExtension(Buffer.from("#EXTM3U\nhttps://media.example.com/test")),
    ).toBeUndefined();
    expect(
      audioExtension(Buffer.from("<html>Not audio</html>")),
    ).toBeUndefined();
    expect(audioExtension(Buffer.alloc(1))).toBeUndefined();
  });
  it("deduplicates parallel lookups, isolates requester IDs, and honors per-guild search order", async () => {
    const resolve = vi.fn(async () => ({
      loadType: LoadType.SEARCH as const,
      data: [raw],
    }));
    const r = new Resolver(
      () => [{ name: "one", available: ["soundcloud", "youtube"], resolve }],
      ["youtube", "soundcloud"],
    );
    const [x, y] = await Promise.all([
      r.search("title", "u1"),
      r.search("title", "u2"),
    ]);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(x[0]!.id).not.toBe(y[0]!.id);
    expect(x[0]?.requestedBy).toBe("u1");
    expect(y[0]?.requestedBy).toBe("u2");
    expect(x[0]?.album).toBe("Album");
    await r.search("title", "u3");
    expect(resolve).toHaveBeenCalledTimes(1);
    await r.search("title", "u3", ["soundcloud"]);
    expect(resolve).toHaveBeenLastCalledWith("scsearch:title");
  });
  it("survives unavailable sources and enforces limits before importing", async () => {
    const fail = new Resolver(
      () => [
        {
          name: "one",
          available: ["soundcloud"],
          resolve: async () => {
            throw Error();
          },
        },
      ],
      ["soundcloud"],
    );
    await expect(fail.search("x", "u")).rejects.toThrow(/unavailable/);
    await expect(fail.search("https://cdn.example.com/f", "u")).rejects.toThrow(
      /disabled/,
    );
    await expect(fail.search("/secret/file", "u")).rejects.toThrow();
    await expect(
      fail.search("https://youtu.be/abcdefghijk", "u"),
    ).rejects.toThrow(/disabled/);
    const other = new Resolver(
      () => [
        {
          name: "two",
          available: ["soundcloud"],
          resolve: async () => ({
            loadType: LoadType.PLAYLIST,
            data: {
              encoded: "",
              info: { name: "", selectedTrack: 0 },
              pluginInfo: {},
              tracks: Array(501).fill(raw),
            },
          }),
        },
      ],
      ["soundcloud"],
    );
    await expect(
      other.search("https://soundcloud.com/artist/sets/set", "u"),
    ).rejects.toThrow(/500/);
  });
  it("requires a verified alternate for catalog metadata", async () => {
    expect(catalogKey("US-ABC-15-00001")).toEqual({ isrc: "USABC1500001" });
    expect(catalogKey("https://www.deezer.com/en/track/123")).toEqual({
      resource: "https://www.deezer.com/track/123",
    });
    const r = new Resolver(
      () => [
        {
          name: "one",
          available: ["soundcloud"],
          resolve: async () => ({ loadType: LoadType.TRACK, data: raw }),
        },
      ],
      ["soundcloud"],
    );
    const tracks = await r.search("x", "u");
    expect(
      matchCredit({ title: "Title", artist: "ARTIST", length: 999 }, tracks),
    ).toEqual(tracks[0]);
    expect(
      matchCredit({ title: "Title", artist: "Other" }, tracks),
    ).toBeUndefined();
    await expect(r.search("USABC1500001", "u")).rejects.toThrow(
      /metadata is disabled/,
    );
  });

  it("ranks original studio versions ahead of covers, slowed edits, lyrics reuploads, and remixes unless requested", async () => {
    const mk = (
      title: string,
      author: string,
      durationMs: number,
      uri = "https://www.youtube.com/watch?v=12345678901",
    ) => ({
      id: title,
      encoded: title,
      title,
      artist: author,
      source: "youtube",
      durationMs,
      isStream: false,
      seekable: true,
      requestedBy: "u",
      url: uri,
    });

    const rankedSanson = rankSearchTracks("Sanson Ki Mala", [
      mk("Sanson Ki Mala (From “Mirzapur The Movie”)", "Madhur Sharma", 189000),
      mk(
        "Sanson Ki Mala",
        "Rahat Fateh Ali Khan",
        286000,
        "https://music.youtube.com/watch?v=0TAq_wg4gXU",
      ),
      mk("Sanson Ki Mala (Metal Remix)", "Cover Artist", 240000),
    ]);
    expect(rankedSanson[0]!.artist).toBe("Rahat Fateh Ali Khan");

    const rankedBlinding = rankSearchTracks("Blinding Lights", [
      mk("The Weeknd - Blinding Lights (Official Video)", "The Weeknd", 263000),
      mk("Blinding Lights (Slowed + Reverb)", "Uploader", 230000),
      mk(
        "Blinding Lights (Official Audio)",
        "The Weeknd - Topic",
        204000,
        "https://music.youtube.com/watch?v=fHI8X4OXluQ",
      ),
    ]);
    expect(rankedBlinding[0]!.title).toContain("Official Audio");

    // Explicit variant queries still return the requested variant first
    const rankedSlowed = rankSearchTracks("Blinding Lights slowed", [
      mk("Blinding Lights", "The Weeknd", 202000),
      mk("Blinding Lights (Slowed + Reverb)", "Uploader", 230000),
    ]);
    expect(rankedSlowed[0]!.title).toContain("Slowed");

    // Case-insensitive search cache hit + spotify search prefix routing
    const spResolve = vi.fn(async () => ({
      loadType: LoadType.SEARCH as const,
      data: [raw],
    }));
    const resolver = new Resolver(
      () => [{ name: "s", available: ["spotify"], resolve: spResolve }],
      ["spotify"],
    );
    await resolver.search("Blinding Lights", "u1");
    await resolver.search("blinding lights", "u2");
    expect(spResolve).toHaveBeenCalledTimes(1);
    expect(spResolve).toHaveBeenCalledWith("spsearch:Blinding Lights");
  });

  it("uses LavaSrc directly for Spotify playlists when the node supports spotify", async () => {
    const sample: RawTrack = {
      encoded: "e-sp-pl",
      info: {
        identifier: "sp1",
        isSeekable: true,
        author: "The Weeknd",
        length: 200_000,
        isStream: false,
        position: 0,
        title: "Blinding Lights",
        uri: "https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b",
        isrc: "USUG11904206",
        sourceName: "spotify",
      },
      pluginInfo: {},
    };
    const spResolve = vi.fn(async () => ({
      loadType: LoadType.PLAYLIST as const,
      data: {
        encoded: "",
        info: { name: "Starboy Mix", selectedTrack: -1 },
        pluginInfo: {},
        tracks: [sample],
      },
    }));
    const resolver = new Resolver(
      () => [
        {
          name: "primary",
          available: ["spotify", "ytmusic"],
          resolve: spResolve,
        },
      ],
      ["ytmusic", "spotify"],
    );
    const tracks = await resolver.search(
      "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
      "u1",
    );
    expect(spResolve).toHaveBeenCalledTimes(1);
    expect(spResolve).toHaveBeenCalledWith(
      "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
    );
    expect(tracks).toHaveLength(1);
    expect(tracks[0]?.title).toBe("Blinding Lights");
  });

  it("throws a clear Spotify credential error when playlist import cannot resolve", async () => {
    const resolver = new Resolver(
      () => [
        {
          name: "primary",
          available: ["ytmusic"],
          resolve: vi.fn(async () => ({
            loadType: LoadType.EMPTY as const,
            data: {},
          })),
        },
      ],
      ["ytmusic"],
    );
    await expect(
      resolver.search(
        "https://open.spotify.com/album/4yP0hdKOZPNshxUOjY0cZj",
        "u1",
      ),
    ).rejects.toThrow("Spotify's API policy");
  });

  it("falls back to oEmbed search for single Spotify track URLs when LavaSrc is unavailable", async () => {
    const sample: RawTrack = {
      encoded: "e-ytm",
      info: {
        identifier: "yt1",
        isSeekable: true,
        author: "Daft Punk",
        length: 248_000,
        isStream: false,
        position: 0,
        title: "Instant Crush",
        uri: "https://music.youtube.com/watch?v=a5uQMwRMHcs",
        sourceName: "youtube",
      },
      pluginInfo: {},
    };
    const ytmResolve = vi.fn(async () => ({
      loadType: LoadType.SEARCH as const,
      data: [sample],
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.startsWith("https://open.spotify.com/oembed")) {
          return new Response(
            JSON.stringify({
              title: "Instant Crush",
              author_name: "Daft Punk",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      }),
    );
    try {
      const resolver = new Resolver(
        () => [
          { name: "primary", available: ["youtube"], resolve: ytmResolve },
        ],
        ["ytmusic"],
        undefined,
        new MusicBrainz("ops@example.com"),
      );
      const tracks = await resolver.search(
        "https://open.spotify.com/track/2cGxRwrMyEAp8dEbuZaVv6",
        "u1",
      );
      expect(tracks).toHaveLength(1);
      expect(tracks[0]?.title).toBe("Instant Crush");
      expect(ytmResolve).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resolves multi-credit Deezer albums with bounded concurrency (<= 4)", async () => {
    const items = Array.from({ length: 8 }, (_, idx) => ({
      title: `Track ${idx + 1}`,
      artist: { name: `Artist ${idx + 1}` },
      isrc: `USRC0000000${idx}`,
      duration: 180,
    }));
    let inFlight = 0;
    let peak = 0;
    const ytmResolve = vi.fn(async (query: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      const num =
        items.findIndex((item) => query.includes(item.title)) + 1 || 1;
      return {
        loadType: LoadType.SEARCH as const,
        data: [
          {
            encoded: `e-${num}`,
            info: {
              identifier: `id-${num}`,
              isSeekable: true,
              author: `Artist ${num}`,
              length: 180_000,
              isStream: false,
              position: 0,
              title: `Track ${num}`,
              uri: `https://music.youtube.com/watch?v=${num}`,
              sourceName: "youtube",
            },
            pluginInfo: {},
          },
        ],
      };
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url === "https://api.deezer.com/album/12345") {
          return new Response(
            JSON.stringify({
              title: "Synthetic Album",
              tracks: { data: items },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      }),
    );
    try {
      const resolver = new Resolver(
        () => [
          { name: "primary", available: ["youtube"], resolve: ytmResolve },
        ],
        ["ytmusic"],
        undefined,
        new MusicBrainz("ops@example.com"),
      );
      const tracks = await resolver.search(
        "https://www.deezer.com/album/12345",
        "u1",
      );
      expect(tracks).toHaveLength(8);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects AI covers, multi-artist mashups, remakes, wrong-artist covers, and mismatched cuts even on long tracks", () => {
    const mkSc = (
      title: string,
      artist: string,
      durationMs: number,
      url = `https://soundcloud.com/u/${encodeURIComponent(title)}`,
    ) => ({
      id: title,
      encoded: title,
      title,
      artist,
      source: "soundcloud",
      durationMs,
      isStream: false,
      seekable: true,
      requestedBy: "u",
      url,
    });

    const dillagi = rankSearchTracks(
      "Nusrat Fateh Ali Khan Tumhen Dillagi Bhool Jani Paregee",
      [
        mkSc(
          "Tumhen Dil Lagi Bhool Jani Parygee By Nusrat Fathe Ali Khan",
          "Ammar Ahmed Mery",
          603_000,
        ),
        mkSc(
          "Tumhe Dillagi Bhool Jani Paray Gi",
          "Nusrat Fateh Ali Khan",
          1_003_000,
        ),
        mkSc(
          "Tumhain Dillagi Bhool Jani - Nusrat Fateh Ali Khan",
          "Zarathustra Baloch",
          987_000,
        ),
      ],
      { targetDurationMs: 983_000, artist: "Nusrat Fateh Ali Khan" },
    );
    expect(dillagi[0]!.artist).toBe("Nusrat Fateh Ali Khan");

    const sanson = rankSearchTracks(
      "Nusrat Fateh Ali Khan Sanson Ki Mala Peh Simroon",
      [
        mkSc(
          "Sanson Ki Mala - Nusrat Fateh Ali Khan - Rahat - Atif Aslam - Diljit - Arijit.mp3",
          "Ali",
          280_000,
        ),
        mkSc(
          "Sanson_Ki_Mala___Nusrat_Fateh_Ali_Khan_x_Rahat_x_Atif_Aslam_x_Diljit_x_Arijit_-_AI_Cover",
          "Aashir Butt",
          280_000,
        ),
        mkSc(
          "Sanson Ki Mala Pe - Metal mix - remix - Ustad Nusrat Fateh Ali Khan - NFAK x Andre Antunes",
          "Etch",
          283_000,
        ),
        mkSc(
          "Sanson Ki Mala Pe Nusrat Fateh Ali Khan",
          "Nusrat Fateh Ali Khan",
          990_000,
        ),
      ],
      { targetDurationMs: 382_000, artist: "Nusrat Fateh Ali Khan" },
    );
    expect(sanson[0]!.artist).toBe("Nusrat Fateh Ali Khan");

    const kehna = rankSearchTracks(
      "Nusrat Fateh Ali Khan Kehna Ghalat Ghalat",
      [
        mkSc(
          "Kehna Ghalat Ghalat _ Zamad Baig (Official Audio) _ Nusrat Fateh Ali Khan",
          "Paradise of Musik",
          249_000,
        ),
        mkSc(
          "Kehna Ghalat Ghalat To Chhupana Sahi Sahi - Nusrat Fateh Ali Khan",
          "Nusrat Fateh Ali Khan",
          759_000,
        ),
      ],
      { artist: "Nusrat Fateh Ali Khan" },
    );
    expect(kehna[0]!.artist).toBe("Nusrat Fateh Ali Khan");

    const sochta = rankSearchTracks(
      "Nusrat Fateh Ali Khan Sochta Hoon",
      [
        mkSc(
          "SOCHTA HOON BY MANAN BHARDWAJ(NUSRAT FATEH ALI KHAN)",
          "VIJΔY",
          229_000,
        ),
        mkSc(
          "Nusrat Fateh Ali Khan - Sochta Hoon Ke Wo Kitne Masoom Thay (Remix)",
          "Musical Dude",
          279_000,
        ),
        mkSc(
          "Sochta Hoon Ke Woh Kitne Masoom Thay - Nusrat Fateh Ali Khan Qawwal",
          "Nusrat Fateh Ali Khan",
          1_535_000,
        ),
      ],
      { artist: "Nusrat Fateh Ali Khan" },
    );
    expect(sochta[0]!.artist).toBe("Nusrat Fateh Ali Khan");

    const typoQuery = rankSearchTracks(
      "Sason ki mala pe by nusrat fateh ali khan",
      [
        mkSc("Sason Ki Mala", "Ayush Sharma", 282_000),
        mkSc(
          "Sason ki mala pe by nusrat fateh ali khan",
          "Ayush Sharma",
          283_000,
        ),
        mkSc("Sanson_Ki_Mala_AI_Cover", "Aashir Butt", 280_000),
        mkSc(
          "Sanson Ki Mala Pe Nusrat Fateh Ali Khan",
          "Nusrat Fateh Ali Khan",
          990_000,
        ),
      ],
    );
    expect(typoQuery[0]!.artist).toBe("Nusrat Fateh Ali Khan");

    const rahatCoverVsOriginal = rankSearchTracks(
      "Nusrat Fateh Ali Khan Sanson Ki Mala Peh Simroon",
      [
        mkSc(
          "Sanson Ki Mala By Ustad Rahat Fateh Ali Khan",
          "Umar Khyali",
          286_000,
        ),
        mkSc(
          "Sanson Ki Mala Pe Nusrat Fateh Ali Khan",
          "Nusrat Fateh Ali Khan",
          990_000,
        ),
      ],
      { artist: "Nusrat Fateh Ali Khan" },
    );
    expect(rahatCoverVsOriginal[0]!.artist).toBe("Nusrat Fateh Ali Khan");
  });
});
