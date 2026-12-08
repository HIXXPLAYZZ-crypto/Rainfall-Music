import { describe, expect, it, vi } from "vitest";
import { LoadType, type Track as RawTrack } from "shoukaku";
import {
  SpotifyApiError,
  SpotifyClient,
  openSpotifyToken,
  parseSpotifyTarget,
  sealSpotifyToken,
} from "../packages/engine/spotify.js";
import { Resolver } from "../packages/engine/providers.js";

function sampleRaw(
  title: string,
  artist: string,
  length = 200_000,
  isrc?: string,
): RawTrack {
  return {
    encoded: "enc-" + title,
    info: {
      identifier: "yt-" + title,
      title,
      author: artist,
      length,
      isSeekable: true,
      isStream: false,
      position: 0,
      sourceName: "youtube",
      uri: "https://music.youtube.com/watch?v=" + encodeURIComponent(title),
      ...(isrc ? { isrc } : {}),
    },
    pluginInfo: {},
  };
}

describe("Native Spotify Web API client and progressive playlist loading", () => {
  it("parses Spotify URIs and international/play URLs cleanly", () => {
    expect(parseSpotifyTarget("spotify:track:0VjIjW4GlUZAMYd2vXMi3b")).toEqual({
      kind: "track",
      id: "0VjIjW4GlUZAMYd2vXMi3b",
      canonicalUrl: "https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b",
    });
    expect(
      parseSpotifyTarget(
        "https://open.spotify.com/intl-pt-br/album/4yP0hdKOZPNshxUOjY0cZj?si=abc123",
      ),
    ).toEqual({
      kind: "album",
      id: "4yP0hdKOZPNshxUOjY0cZj",
      canonicalUrl: "https://open.spotify.com/album/4yP0hdKOZPNshxUOjY0cZj",
    });
    expect(
      parseSpotifyTarget(
        "https://play.spotify.com/artist/1Xyo4u8uXC1ZmMpatF05PJ?utm_source=test",
      ),
    ).toEqual({
      kind: "artist",
      id: "1Xyo4u8uXC1ZmMpatF05PJ",
      canonicalUrl: "https://open.spotify.com/artist/1Xyo4u8uXC1ZmMpatF05PJ",
    });
    expect(
      parseSpotifyTarget("https://open.spotify.com/track/bad"),
    ).toBeUndefined();
  });

  it("seals and opens user OAuth refresh tokens with AES-256-GCM", () => {
    const secret = "test-session-secret-with-at-least-32-chars";
    const sealed = sealSpotifyToken(secret, "sp-refresh-token-value");
    expect(sealed).not.toContain("sp-refresh-token-value");
    expect(openSpotifyToken(secret, sealed)).toBe("sp-refresh-token-value");
    const tampered = sealed.slice(0, -4) + "AAAA";
    expect(() => openSpotifyToken(secret, tampered)).toThrow();
  });

  it("caches Client Credentials tokens, paginates albums, falls back for Dev Mode artists, and handles 429 Retry-After", async () => {
    const store = new Map<string, string>();
    let tokenCalls = 0;
    let searchRetried = false;

    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url === "https://accounts.spotify.com/api/token") {
          tokenCalls++;
          expect(init?.method).toBe("POST");
          return new Response(
            JSON.stringify({ access_token: "cc-tok-1", expires_in: 3600 }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url.includes("/v1/albums/4yP0hdKOZPNshxUOjY0cZj?") ||
          url.endsWith("/v1/albums/4yP0hdKOZPNshxUOjY0cZj?market=IN")
        ) {
          return new Response(
            JSON.stringify({
              name: "After Hours",
              tracks: {
                items: [
                  {
                    name: "Alone Again",
                    duration_ms: 250_000,
                    explicit: false,
                    artists: [{ name: "The Weeknd" }],
                  },
                ],
                next: "https://api.spotify.com/v1/albums/4yP0hdKOZPNshxUOjY0cZj/tracks?offset=1&limit=50&market=IN",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/v1/albums/4yP0hdKOZPNshxUOjY0cZj/tracks")) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  name: "Blinding Lights",
                  duration_ms: 200_000,
                  explicit: false,
                  artists: [{ name: "The Weeknd" }],
                },
              ],
              next: null,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/v1/artists/1Xyo4u8uXC1ZmMpatF05PJ")) {
          return new Response(JSON.stringify({ name: "The Weeknd" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/v1/artists/1Xyo4u8uXC1ZmMpatF05PJ/top-tracks")) {
          return new Response(
            JSON.stringify({ error: { status: 403, message: "Forbidden" } }),
            {
              status: 403,
              headers: { "content-type": "application/json" },
            },
          );
        }
        if (url.startsWith("https://api.spotify.com/v1/search")) {
          if (!searchRetried) {
            searchRetried = true;
            return new Response(null, {
              status: 429,
              headers: { "retry-after": "0" },
            });
          }
          return new Response(
            JSON.stringify({
              tracks: {
                items: [
                  {
                    name: "Starboy",
                    duration_ms: 230_000,
                    explicit: true,
                    external_ids: { isrc: "USUG11600976" },
                    artists: [{ name: "The Weeknd" }],
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/items")) {
          return new Response(
            JSON.stringify({
              error: {
                status: 401,
                message: "Valid user authentication required",
              },
            }),
            {
              status: 401,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response("unexpected", { status: 500 });
      },
    );

    const spotify = new SpotifyClient({
      clientId: "sp-client-id",
      clientSecret: "sp-client-secret",
      market: "IN",
      cache: {
        get: async (k) => store.get(k) ?? null,
        set: async (k, v) => {
          store.set(k, v);
        },
      },
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const albumCredits = await spotify.resolve(
      parseSpotifyTarget(
        "https://open.spotify.com/album/4yP0hdKOZPNshxUOjY0cZj",
      )!,
      50,
    );
    expect(albumCredits.map((c) => c.title)).toEqual([
      "Alone Again",
      "Blinding Lights",
    ]);
    expect(albumCredits[0]?.album).toBe("After Hours");

    const artistCredits = await spotify.resolve(
      parseSpotifyTarget(
        "https://open.spotify.com/artist/1Xyo4u8uXC1ZmMpatF05PJ",
      )!,
      20,
    );
    expect(artistCredits[0]).toMatchObject({
      title: "Starboy",
      isrc: "USUG11600976",
      explicit: true,
    });
    expect(tokenCalls).toBe(1);
    expect(searchRetried).toBe(true);

    await expect(
      spotify.resolve(
        parseSpotifyTarget(
          "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
        )!,
        20,
      ),
    ).rejects.toThrow(SpotifyApiError);
  });

  it("blocks unsafe redirects when expanding spotify.link short URLs", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://127.0.0.1/admin" },
        }),
    );
    const spotify = new SpotifyClient({
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    await expect(
      spotify.expandShortUrl("https://spotify.link/abc123"),
    ).rejects.toThrow();

    const validMock = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: {
            location:
              "https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b?si=secret",
          },
        }),
    );
    const spotifyOk = new SpotifyClient({
      fetchFn: validMock as unknown as typeof fetch,
    });
    expect(
      await spotifyOk.expandShortUrl("https://spotify.link/valid"),
    ).toEqual({
      kind: "track",
      id: "0VjIjW4GlUZAMYd2vXMi3b",
      canonicalUrl: "https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b",
    });
  });

  it("starts progressive Spotify album playback on Track 1 and cancels background loading cleanly", async () => {
    const albumItems = Array.from({ length: 10 }, (_, idx) => ({
      name: `Song ${idx + 1}`,
      duration_ms: 200_000,
      explicit: false,
      artists: [{ name: "Artist" }],
    }));
    const spotify = new SpotifyClient({
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url === "https://accounts.spotify.com/api/token") {
          return new Response(
            JSON.stringify({ access_token: "tok", expires_in: 3600 }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            name: "Progressive Album",
            tracks: { items: albumItems, next: null },
          }),
          {
            status: 200,
          },
        );
      }) as unknown as typeof fetch,
    });

    let resolvedQueries = 0;
    const resolver = new Resolver(
      () => [
        {
          name: "primary",
          available: ["youtube"],
          resolve: vi.fn(async (q: string) => {
            resolvedQueries++;
            const match = /Song (\d+)/.exec(q);
            const num = match?.[1] ?? "1";
            await new Promise((r) => setTimeout(r, 10));
            return {
              loadType: LoadType.SEARCH as const,
              data: [sampleRaw(`Song ${num}`, "Artist")],
            };
          }),
        },
      ],
      ["ytmusic"],
      undefined,
      undefined,
      undefined,
      spotify,
    );

    const controller = new AbortController();
    const prog = await resolver.searchProgressive(
      "https://open.spotify.com/album/4yP0hdKOZPNshxUOjY0cZj",
      "u1",
      { maxPlaylist: 50, signal: controller.signal },
    );
    expect(prog.initial).toHaveLength(1);
    expect(prog.initial[0]?.title).toBe("Song 1");
    expect(prog.totalExpected).toBe(10);
    // Only Track 1 had to be searched before playback started.
    expect(resolvedQueries).toBe(1);

    const batches: string[] = [];
    await prog.continueLoading?.({
      maxQueue: 10,
      signal: controller.signal,
      onBatch: async (tracks) => {
        batches.push(...tracks.map((t) => t.title));
        controller.abort();
      },
    });
    expect(batches.length).toBeGreaterThan(0);
    expect(batches.length).toBeLessThan(9);
  });
});
