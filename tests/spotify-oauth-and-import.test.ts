import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { type AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { Collection, type Client, type Interaction } from "discord.js";
import { LoadType, type Track as RawTrack } from "shoukaku";
import { configFrom, spotifyTokenSecret } from "../packages/core/config.js";
import { parsePlaylistImport } from "../packages/core/playlist-import.js";
import { MusicPlatform, type Audio } from "../packages/core/platform.js";
import { Store } from "../packages/core/store.js";
import { memoryRedisClient, Transient } from "../packages/core/transient.js";
import {
  PublicError,
  type Actor,
  type Snapshot,
} from "../packages/core/contracts.js";
import { defaults } from "../packages/core/settings.js";
import { initialState } from "../packages/engine/state.js";
import { Resolver } from "../packages/engine/providers.js";
import {
  SpotifyClient,
  openSpotifyToken,
  parseSpotifyTarget,
  sealSpotifyToken,
} from "../packages/engine/spotify.js";
import { downloadPlaylistAttachment } from "../apps/bot/attachments.js";
import { commandData } from "../apps/bot/commands.js";
import { createControl } from "../apps/bot/control.js";
import { createInteractions } from "../apps/bot/interactions.js";
import { renderPanel } from "../apps/bot/panel.js";
import { Panels } from "../apps/bot/panels.js";
import { parsePrefixCommand } from "../apps/bot/index.js";
import { createSpotifyCallbackServer } from "../apps/api/server.js";

function sampleRaw(title: string, artist: string): RawTrack {
  return {
    encoded: Buffer.from(`${artist}-${title}`).toString("base64"),
    info: {
      identifier: `${artist}-${title}`,
      isSeekable: true,
      author: artist,
      length: 195_000,
      isStream: false,
      position: 0,
      title,
      uri: `https://music.youtube.com/watch?v=${encodeURIComponent(title)}`,
      sourceName: "youtube",
      artworkUrl: undefined,
      isrc: undefined,
    },
    pluginInfo: {},
  };
}

function makeSpotifyDbMock() {
  const guilds = new Map<
    string,
    {
      settings?: unknown;
      session?: { document: unknown; revision: number; active: boolean };
    }
  >();
  const users = new Map<
    string,
    { id: string; historyEnabled: boolean; locale: string | null }
  >();
  const spotifyAccounts = new Map<
    string,
    {
      userId: string;
      encryptedAccess: string;
      encryptedRefresh: string;
      expiresAt: Date;
      scope: string;
      displayName: string | null;
      product: string | null;
      updatedAt: Date;
    }
  >();
  const receipts = new Set<string>();

  const db = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => [{ ok: 1 }]),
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
      deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
        guilds.delete(where.id);
      }),
    },
    guildSettings: {
      upsert: vi.fn(async () => ({})),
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
    controlPanel: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async () => ({})),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    user: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) =>
          users.get(where.id) ?? null,
      ),
      upsert: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (!users.has(where.id)) {
          users.set(where.id, {
            id: where.id,
            historyEnabled: true,
            locale: null,
          });
        }
        return users.get(where.id)!;
      }),
      create: vi.fn(
        async ({ data }: { data: { id: string; historyEnabled: boolean } }) => {
          const u = {
            id: data.id,
            historyEnabled: data.historyEnabled,
            locale: null,
          };
          users.set(u.id, u);
          return u;
        },
      ),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        users.delete(where.id);
        spotifyAccounts.delete(where.id);
      }),
    },
    spotifyAccount: {
      findUnique: vi.fn(
        async ({ where }: { where: { userId: string } }) =>
          spotifyAccounts.get(where.userId) ?? null,
      ),
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { userId: string };
          create: {
            userId: string;
            encryptedAccess: string;
            encryptedRefresh: string;
            expiresAt: Date;
            scope: string;
            displayName?: string | null;
            product?: string | null;
          };
          update: Partial<{
            encryptedAccess: string;
            encryptedRefresh: string;
            expiresAt: Date;
            scope: string;
            displayName?: string | null;
            product?: string | null;
          }>;
        }) => {
          const existing = spotifyAccounts.get(where.userId);
          const record = existing
            ? { ...existing, ...update, updatedAt: new Date() }
            : {
                userId: create.userId,
                encryptedAccess: create.encryptedAccess,
                encryptedRefresh: create.encryptedRefresh,
                expiresAt: create.expiresAt,
                scope: create.scope,
                displayName: create.displayName ?? null,
                product: create.product ?? null,
                updatedAt: new Date(),
              };
          spotifyAccounts.set(where.userId, record);
          return record;
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { userId: string };
          data: Record<string, unknown>;
        }) => {
          const existing = spotifyAccounts.get(where.userId);
          if (!existing) return { count: 0 };
          spotifyAccounts.set(where.userId, {
            ...existing,
            ...data,
            updatedAt: new Date(),
          });
          return { count: 1 };
        },
      ),
      deleteMany: vi.fn(async ({ where }: { where: { userId: string } }) => ({
        count: spotifyAccounts.delete(where.userId) ? 1 : 0,
      })),
    },
    auditLog: {
      create: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    receipt: {
      createMany: vi.fn(
        async ({
          data,
        }: {
          data: { id: string }[];
          skipDuplicates?: boolean;
        }) => {
          let count = 0;
          for (const d of data) {
            if (!receipts.has(d.id)) {
              receipts.add(d.id);
              count++;
            }
          }
          return { count };
        },
      ),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
  };
  return { db, spotifyAccounts };
}

const baseEnv: Record<string, string> = {
  DISCORD_TOKEN: "x".repeat(32),
  DISCORD_APPLICATION_ID: "123456789012345678",
  DATABASE_URL: "postgresql://user:pass@127.0.0.1:5432/sonata",
  LAVALINK_NODES: '[{"name":"main","url":"lavalink:2333","auth":"pw"}]',
  NODE_ENV: "production",
  DASHBOARD_ENABLED: "false",
};

describe("Spotify OAuth config, PKCE flow, encryption & error differentiation", () => {
  it("validates Spotify redirect URIs and TOKEN_ENCRYPTION_KEY in production", () => {
    expect(() =>
      configFrom({
        ...baseEnv,
        SPOTIFY_REDIRECT_URI: "http://127.0.0.1:8888/auth/spotify/callback",
        TOKEN_ENCRYPTION_KEY: "a".repeat(64),
      }),
    ).not.toThrow();

    expect(() =>
      configFrom({
        ...baseEnv,
        SPOTIFY_REDIRECT_URI: "http://[::1]:8888/auth/spotify/callback",
      }),
    ).not.toThrow();

    expect(() =>
      configFrom({
        ...baseEnv,
        SPOTIFY_REDIRECT_URI: "https://music.example.org/auth/spotify/callback",
      }),
    ).not.toThrow();

    expect(() =>
      configFrom({
        ...baseEnv,
        SPOTIFY_REDIRECT_URI: "http://localhost:8888/auth/spotify/callback",
      }),
    ).toThrow(/loopback IP/);

    expect(() =>
      configFrom({
        ...baseEnv,
        SPOTIFY_REDIRECT_URI: "http://198.51.100.10:8888/auth/spotify/callback",
      }),
    ).toThrow(/loopback IP/);

    expect(() =>
      configFrom({
        ...baseEnv,
        TOKEN_ENCRYPTION_KEY: "too-short",
      }),
    ).toThrow(/TOKEN_ENCRYPTION_KEY/);

    const env = configFrom({
      ...baseEnv,
      TOKEN_ENCRYPTION_KEY: "secret-encryption-key-of-32-chars!",
    });
    expect(spotifyTokenSecret(env)).toBe("secret-encryption-key-of-32-chars!");
  });

  it("encrypts tokens with HKDF AES-256-GCM and isolates per secret", () => {
    const sealed1 = sealSpotifyToken(
      "key-alpha-32-chars-minimum-1234",
      "tok-1",
    );
    const sealed2 = sealSpotifyToken(
      "key-alpha-32-chars-minimum-1234",
      "tok-1",
    );
    expect(sealed1).not.toBe(sealed2);
    expect(sealed1).not.toContain("tok-1");
    expect(openSpotifyToken("key-alpha-32-chars-minimum-1234", sealed1)).toBe(
      "tok-1",
    );
    expect(() =>
      openSpotifyToken("wrong-key-32-chars-minimum-1234", sealed1),
    ).toThrow();
  });

  it("distinguishes missing auth, revoked token, 403 Dev Mode policy, and supports paginated /items order", async () => {
    const playlistTarget = parseSpotifyTarget(
      "https://open.spotify.com/playlist/2fjCVJ2ROOc8QXlhk4ywug",
    )!;
    const singleTrackTarget = parseSpotifyTarget(
      "https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b",
    )!;

    const authRestrictedClient = new SpotifyClient({
      clientId: "cid",
      clientSecret: "csec",
      fetchFn: vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "https://accounts.spotify.com/api/token") {
          return new Response(
            JSON.stringify({
              access_token: "cc-token",
              expires_in: 3600,
            }),
            { status: 200 },
          );
        }
        return new Response("unauthorized", { status: 401 });
      }) as unknown as typeof fetch,
    });
    await expect(
      authRestrictedClient.resolve(playlistTarget, 50),
    ).rejects.toMatchObject({
      name: "SpotifyApiError",
      kind: "auth_required",
      status: 401,
    });

    const authHeaderLog: string[] = [];
    const page1 = {
      items: [
        {
          is_local: true,
          item: { name: "Local File", artists: [{ name: "Local" }] },
        },
        {
          item: {
            type: "episode",
            name: "Podcast Episode",
            artists: [{ name: "Host" }],
          },
        },
        {
          item: {
            type: "track",
            name: "Track One (2026 item)",
            duration_ms: 210_000,
            artists: [{ name: "Artist A" }],
          },
        },
        {
          track: {
            type: "track",
            name: "Track Two (legacy track)",
            duration_ms: 190_000,
            artists: [{ name: "Artist B" }],
          },
        },
      ],
      next: "https://api.spotify.com/v1/playlists/2fjCVJ2ROOc8QXlhk4ywug/items?offset=2&limit=50",
    };
    const page2 = {
      items: [
        {
          item: {
            type: "track",
            name: "Track Three",
            duration_ms: 180_000,
            artists: [{ name: "Artist C" }],
          },
        },
      ],
      next: null,
    };

    const client = new SpotifyClient({
      clientId: "cid",
      clientSecret: "csec",
      redirectUri: "http://127.0.0.1:8888/auth/spotify/callback",
      market: "IN",
      fetchFn: vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const auth =
            (init?.headers as Record<string, string> | undefined)
              ?.authorization ?? "";
          if (url === "https://accounts.spotify.com/api/token") {
            return new Response(
              JSON.stringify({
                access_token: "cc-app-token",
                expires_in: 3600,
              }),
              { status: 200 },
            );
          }
          if (url.includes("/tracks/0VjIjW4GlUZAMYd2vXMi3b")) {
            return new Response(
              JSON.stringify({
                name: "Blinding Lights",
                duration_ms: 200_000,
                artists: [{ name: "The Weeknd" }],
              }),
              { status: 200 },
            );
          }
          authHeaderLog.push(auth);
          if (auth === "Bearer revoked-token") {
            return new Response(
              JSON.stringify({ error: { message: "Invalid access token" } }),
              {
                status: 401,
              },
            );
          }
          if (auth === "Bearer third-party-blocked") {
            return new Response(
              JSON.stringify({ error: { status: 403, message: "Forbidden" } }),
              { status: 403 },
            );
          }
          if (url.includes("offset=2")) {
            return new Response(JSON.stringify(page2), { status: 200 });
          }
          if (url.includes("/playlists/2fjCVJ2ROOc8QXlhk4ywug/items")) {
            return new Response(JSON.stringify(page1), { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
      ) as unknown as typeof fetch,
    });

    const single = await client.resolve(singleTrackTarget, 10);
    expect(single[0]?.title).toBe("Blinding Lights");

    await expect(
      client.resolve(playlistTarget, 50, "revoked-token"),
    ).rejects.toMatchObject({ kind: "token_invalid", status: 401 });

    await expect(
      client.resolve(playlistTarget, 50, "third-party-blocked"),
    ).rejects.toMatchObject({ kind: "restricted", status: 403 });

    const unlinkedPublic = await client.resolve(playlistTarget, 50);
    expect(unlinkedPublic.map((t) => t.title)).toEqual([
      "Track One (2026 item)",
      "Track Two (legacy track)",
      "Track Three",
    ]);
    expect(authHeaderLog).toContain("Bearer cc-app-token");

    const ordered = await client.resolve(
      playlistTarget,
      50,
      "valid-user-token",
    );
    expect(ordered.map((t) => t.title)).toEqual([
      "Track One (2026 item)",
      "Track Two (legacy track)",
      "Track Three",
    ]);
    expect(authHeaderLog).toContain("Bearer valid-user-token");

    const editorialTarget = parseSpotifyTarget(
      "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
    )!;
    await expect(client.resolve(editorialTarget, 50)).rejects.toMatchObject({
      kind: "restricted",
      status: 404,
    });
  });

  it("enforces per-Discord-user PKCE state binding, encrypts tokens at rest, and auto-refreshes expired tokens", async () => {
    const { db, spotifyAccounts } = makeSpotifyDbMock();
    const store = new Store(db as never, {
      ...defaults,
      cooldownSeconds: 0,
      searchSources: ["ytmusic"],
    });
    const redis = memoryRedisClient();
    await redis.connect();
    const cache = new Transient(redis);

    let exchangedCode = "";
    let refreshedCount = 0;
    const spotify = new SpotifyClient({
      clientId: "cid",
      clientSecret: "csec",
      redirectUri: "http://127.0.0.1:8888/auth/spotify/callback",
      fetchFn: vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const body = String(init?.body ?? "");
          const auth =
            (init?.headers as Record<string, string> | undefined)
              ?.authorization ?? "";
          if (url === "https://accounts.spotify.com/api/token") {
            if (body.includes("grant_type=client_credentials")) {
              return new Response(
                JSON.stringify({
                  access_token: "cc-app-token",
                  expires_in: 3600,
                }),
                { status: 200 },
              );
            }
            if (body.includes("grant_type=authorization_code")) {
              exchangedCode = new URLSearchParams(body).get("code") ?? "";
              return new Response(
                JSON.stringify({
                  access_token: "user-a-access-1",
                  refresh_token: "user-a-refresh-1",
                  expires_in: 3600,
                  scope:
                    "playlist-read-private playlist-read-collaborative user-read-private",
                }),
                { status: 200 },
              );
            }
            if (body.includes("grant_type=refresh_token")) {
              refreshedCount++;
              return new Response(
                JSON.stringify({
                  access_token: "user-a-access-2",
                  refresh_token: "user-a-refresh-2",
                  expires_in: 3600,
                }),
                { status: 200 },
              );
            }
          }
          if (url === "https://api.spotify.com/v1/me") {
            return new Response(
              JSON.stringify({
                id: "sp-user-a",
                display_name: "Tester A",
                product: "premium",
              }),
              { status: 200 },
            );
          }
          if (url.includes("/playlists/") && url.includes("/items")) {
            if (
              url.includes("37i9dQZF1DXcBWIGoYBM5M") &&
              auth === "Bearer cc-app-token"
            ) {
              return new Response("requires user auth", { status: 401 });
            }
            if (auth === "Bearer user-a-access-1") {
              return new Response("expired", { status: 401 });
            }
            if (
              url.includes("2fjCVJ2ROOc8QXlhk4ywug") &&
              auth === "Bearer user-a-access-2"
            ) {
              return new Response(
                JSON.stringify({
                  error: { status: 403, message: "Forbidden" },
                }),
                { status: 403 },
              );
            }
            return new Response(
              JSON.stringify({
                items: [
                  {
                    item: {
                      type: "track",
                      name: "Owned Track 1",
                      duration_ms: 195_000,
                      artists: [{ name: "Artist One" }],
                    },
                  },
                ],
                next: null,
              }),
              { status: 200 },
            );
          }
          return new Response("unexpected", { status: 500 });
        },
      ) as unknown as typeof fetch,
    });

    const resolver = new Resolver(
      () => [
        {
          name: "primary",
          available: ["youtube"],
          resolve: vi.fn(async () => ({
            loadType: LoadType.SEARCH as const,
            data: [sampleRaw("Owned Track 1", "Artist One")],
          })),
        },
      ],
      ["ytmusic"],
      undefined,
      undefined,
      undefined,
      spotify,
    );

    const audio: Audio = {
      spotify,
      search: (q, req, srcs, tok) => resolver.search(q, req, srcs, tok),
      searchProgressive: (q, req, opts) =>
        resolver.searchProgressive(q, req, opts),
      resolveImportProgressive: (items, req, opts) =>
        resolver.resolveImport(items, req, opts),
      recommend: async () => null,
      sync: async () => {},
      nodes: () => [
        {
          name: "primary",
          ready: true,
          players: 0,
          latencyMs: 12,
          draining: false,
        },
      ],
    };

    const platform = new MusicPlatform(store, cache, audio, {
      owners: [],
      owns: () => true,
      log: () => {},
      shutdown: () => {},
      spotifySecret: "unit-test-encryption-secret-min-32-chars",
      lyrics: {},
    });

    const actorA: Actor = {
      id: "111111111111111111",
      admin: false,
      manageGuild: false,
      roles: [],
      voiceChannelId: "vc-1",
      listeners: 1,
    };
    const actorB: Actor = {
      ...actorA,
      id: "222222222222222222",
    };

    const connectRes = await platform.execute(
      "guild-1",
      actorA,
      "spotify connect",
      {},
      randomUUID(),
    );
    const { authorizeUrl, state } = connectRes.data as {
      authorizeUrl: string;
      state: string;
    };
    expect(authorizeUrl).toContain("code_challenge_method=S256");
    expect(authorizeUrl).toContain("playlist-read-private");

    // Cross-user attempt to consume User A's OAuth state must fail and single-use invalidates state or rejects safely
    await expect(
      platform.execute(
        "guild-1",
        actorB,
        "spotify complete",
        {
          redirect: `http://127.0.0.1:8888/auth/spotify/callback?code=stolen&state=${state}`,
        },
        randomUUID(),
      ),
    ).rejects.toThrow(/different Discord account/);

    // Start a fresh flow for User A and complete it cleanly
    const connect2 = await platform.execute(
      "guild-1",
      actorA,
      "spotify connect",
      {},
      randomUUID(),
    );
    const state2 = (connect2.data as { state: string }).state;
    const completed = await platform.execute(
      "guild-1",
      actorA,
      "spotify complete",
      {
        redirect: ` <http://127.0.0.1:8888/auth/spotify/callback?code=auth-code-99&state=${state2}>\n`,
      },
      randomUUID(),
    );
    expect(exchangedCode).toBe("auth-code-99");
    expect(completed.message).toContain("Tester A");

    // Replay must fail (single-use GETDEL)
    await expect(
      platform.execute(
        "guild-1",
        actorA,
        "spotify complete",
        {
          redirect: `http://127.0.0.1:8888/auth/spotify/callback?code=auth-code-99&state=${state2}`,
        },
        randomUUID(),
      ),
    ).rejects.toThrow(/expired|already been used/);

    // Stored DB tokens must be encrypted, never plaintext
    const savedRow = spotifyAccounts.get(actorA.id)!;
    expect(savedRow.encryptedAccess).not.toContain("user-a-access-1");
    expect(savedRow.encryptedRefresh).not.toContain("user-a-refresh-1");

    // User B cannot access User A's token when playing a playlist
    await expect(
      platform.execute(
        "guild-1",
        actorB,
        "play",
        { query: "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M" },
        randomUUID(),
      ),
    ).rejects.toThrow(/\/spotify connect/);

    // User A plays playlist: initial token triggers 401 -> transparent auto-refresh -> resolves track!
    const playRes = await platform.execute(
      "guild-1",
      actorA,
      "play",
      { query: "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M" },
      randomUUID(),
    );
    expect(refreshedCount).toBe(1);
    expect(playRes.message).toContain("Owned Track 1");
    const updatedRow = spotifyAccounts.get(actorA.id)!;
    expect(
      openSpotifyToken(
        "unit-test-encryption-secret-min-32-chars",
        updatedRow.encryptedRefresh,
      ),
    ).toBe("user-a-refresh-2");

    // Status omits raw secrets/tokens
    const statusRes = await platform.execute(
      "guild-1",
      actorA,
      "spotify status",
    );
    expect(statusRes.message).toContain("Tester A");
    expect(statusRes.message).not.toContain("user-a-access");
    expect(statusRes.message).not.toContain("user-a-refresh");

    // User B plays public playlist directly without /spotify connect; User A falls back from 403 user token to Client Credentials too
    const publicDirect = await platform.execute(
      "guild-1",
      actorB,
      "play",
      { query: "https://open.spotify.com/playlist/2fjCVJ2ROOc8QXlhk4ywug" },
      randomUUID(),
    );
    expect(publicDirect.message).toContain("Owned Track 1");

    const publicConnectedFallback = await platform.execute(
      "guild-1",
      actorA,
      "play",
      { query: "https://open.spotify.com/playlist/2fjCVJ2ROOc8QXlhk4ywug" },
      randomUUID(),
    );
    expect(publicConnectedFallback.message).toContain("Owned Track 1");

    // Privacy delete removes SpotifyAccount tokens cleanly
    await platform.execute(
      "guild-1",
      actorA,
      "privacy delete",
      { confirm: true },
      randomUUID(),
    );
    expect(spotifyAccounts.has(actorA.id)).toBe(false);

    // Progressive CSV import: plays Track 1 immediately and streams remaining rows cleanly
    const csvRows = [
      "Track Name,Artist Name(s),Track Duration (ms)",
      "CSV Song 1,Artist 1,195000",
      "CSV Song 2,Artist 2,195000",
      "CSV Song 3,Artist 3,195000",
      "CSV Song 4,Artist 4,195000",
    ].join("\n");
    const csvProgRes = await platform.execute(
      "guild-prog",
      actorA,
      "queue import",
      { urls: csvRows, format: "csv" },
      randomUUID(),
    );
    expect(csvProgRes.message).toContain("importing 4 tracks");
    await new Promise((r) => setTimeout(r, 80));
    const snapProg = await platform.read("guild-prog");
    expect(
      snapProg.state.queue.length + (snapProg.state.current ? 1 : 0),
    ).toBeGreaterThanOrEqual(2);
    await redis.close();
  });
});

describe("CSV & TXT playlist imports, panel controls, and OAuth HTTP callback", () => {
  it("parses Exportify CSV, Soundiiz CSV, TXT tracklists, JSON exports, and blocks unsafe inputs", async () => {
    const csv =
      "\uFEFFTrack URI,Track Name,Artist Name(s),Album Name,Track Duration (ms),ISRC\n" +
      'spotify:track:1,Blinding Lights,"The Weeknd",After Hours,200040,USUG11904206\n' +
      'spotify:track:2,"Starboy, Deluxe",The Weeknd;Daft Punk,Starboy,230453,USUG11600976\n';
    const parsedCsv = parsePlaylistImport(csv);
    expect(parsedCsv.format).toBe("csv");
    expect(parsedCsv.items).toHaveLength(2);
    expect(parsedCsv.items[0]?.credit).toMatchObject({
      title: "Blinding Lights",
      artist: "The Weeknd",
      isrc: "USUG11904206",
      length: 200040,
    });
    expect(parsedCsv.items[1]?.credit).toMatchObject({
      title: "Starboy, Deluxe",
      artist: "The Weeknd, Daft Punk",
    });

    const txt =
      "# Exported Friday Mix\n" +
      "1. Nusrat Fateh Ali Khan - Tumhen Dillagi\n" +
      "2) Rahat Fateh Ali Khan - Mere Rashke Qamar\n" +
      "- Daft Punk - Around The World\n";
    const parsedTxt = parsePlaylistImport(txt);
    expect(parsedTxt.format).toBe("txt");
    expect(parsedTxt.items.map((x) => x.query)).toEqual([
      "Nusrat Fateh Ali Khan - Tumhen Dillagi",
      "Rahat Fateh Ali Khan - Mere Rashke Qamar",
      "Daft Punk - Around The World",
    ]);

    expect(() => parsePlaylistImport("<!doctype html><html></html>")).toThrow(
      /HTML/,
    );
    expect(() => parsePlaylistImport("a\x00b")).toThrow(/unsupported/);
    expect(() => parsePlaylistImport("a".repeat(300_000))).toThrow(/256 KiB/);

    await expect(
      downloadPlaylistAttachment({
        name: "mix.csv",
        size: 100,
        url: "https://evil.example.org/mix.csv",
      }),
    ).rejects.toThrow(/Discord CDN/);

    const okFile = await downloadPlaylistAttachment(
      {
        name: "mix.csv",
        size: 64,
        url: "https://cdn.discordapp.com/attachments/1/2/mix.csv",
      },
      vi.fn(
        async () => new Response("Track,Artist\nMidnight,M83", { status: 200 }),
      ) as unknown as typeof fetch,
    );
    expect(okFile).toEqual({
      format: "csv",
      content: "Track,Artist\nMidnight,M83",
    });
  });

  it("exposes /spotify commands, panel import/spotify controls within 25 select options, and modal submission", async () => {
    const spCmd = commandData.find((c) => c.name === "spotify");
    expect(spCmd?.options?.map((o) => o.name)).toEqual([
      "connect",
      "status",
      "disconnect",
    ]);
    expect(parsePrefixCommand("!spotify status", { prefix: "!" })).toEqual({
      command: "spotify status",
      args: {},
      trigger: "prefix",
    });
    expect(parsePrefixCommand("!spotify disconnect", { prefix: "!" })).toEqual({
      command: "spotify disconnect",
      args: {},
      trigger: "prefix",
    });

    const snap: Snapshot = {
      revision: 3,
      settings: { ...defaults, djOnly: false, noPrefixUserIds: [] },
      state: {
        ...initialState(65),
        voiceChannelId: "v-1",
      },
    };
    const panel = renderPanel(snap, "en", { fallback: false, voice: true });
    const rawPanel = panel.components[0]!.toJSON() as {
      components: Array<{
        components?: Array<{
          custom_id?: string;
          options?: Array<{ value: string; label: string }>;
        }>;
      }>;
    };
    const selectRow = rawPanel.components.find((c) =>
      c.components?.some((x) => x.custom_id?.includes(":tools")),
    );
    const options = selectRow!.components![0]!.options!;
    expect(options.length).toBeLessThanOrEqual(25);
    expect(options.some((o) => o.value === "import")).toBe(true);
    expect(options.some((o) => o.value === "spotify")).toBe(true);

    // Selecting 'import' opens paragraph modal and submitting routes to queue import
    const guildId = "9001";
    const userId = "8001";
    const platform = {
      read: vi.fn(async () => snap),
      getPanel: vi.fn(async () => ({ channelId: "c-1", messageId: "90001" })),
      setPanel: vi.fn(async () => {}),
      activeGuilds: vi.fn(async () => [guildId]),
      subscribe: vi.fn(() => () => {}),
      nodes: vi.fn(() => []),
      voiceGone: vi.fn(async () => {}),
      voiceMoved: vi.fn(async () => {}),
      removeGuild: vi.fn(async () => {}),
      execute: vi.fn(async (_g, _a, cmd: string) => ({
        message: "OK " + cmd,
        data:
          cmd === "spotify connect"
            ? {
                authorizeUrl:
                  "https://accounts.spotify.com/authorize?state=abc",
              }
            : cmd === "spotify status"
              ? { connected: false }
              : undefined,
      })),
    };
    const panels = new Panels(
      {} as unknown as Client,
      platform as never,
      () => {},
    );
    const mockVc = {
      id: "v-1",
      type: 2,
      full: false,
      isVoiceBased: () => true,
      permissionsFor: () => ({ has: () => true }),
      members: new Collection(),
    };
    const mockGuild: Record<string, unknown> = {
      id: guildId,
      available: true,
      channels: { cache: new Collection([["v-1", mockVc]]) },
    };
    const mockMember = {
      id: userId,
      displayName: "U",
      permissions: { has: () => false },
      roles: { cache: new Collection() },
      voice: {
        channelId: "v-1",
        channel: mockVc,
      },
      guild: mockGuild,
    };
    mockGuild.members = {
      me: { voice: { channelId: "v-1" } },
      fetch: vi.fn(async () => mockMember),
    };
    const control = createControl(
      {
        guilds: { cache: new Collection([[guildId, mockGuild]]) },
      } as unknown as Client,
      platform as never,
      { applicationId: "1", ownerIds: [] },
    );
    const interactions = createInteractions(
      control,
      platform as never,
      panels,
      { applicationId: "1", ownerIds: [] },
    );

    const makeBase = () => ({
      id: randomUUID(),
      guildId,
      guild: mockGuild,
      channelId: "v-1",
      message: { id: "90001" },
      locale: "en",
      user: { id: userId },
      member: mockMember,
      deferred: false,
      replied: false,
      inCachedGuild: () => true,
      isAutocomplete: () => false,
      isChatInputCommand: () => false,
      isButton: () => false,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      deferReply: vi.fn(async function (this: { deferred: boolean }) {
        this.deferred = true;
      }),
      editReply: vi.fn(async () => ({})),
      reply: vi.fn(async () => ({})),
      showModal: vi.fn(async () => {}),
    });

    const selectImport = {
      ...makeBase(),
      customId: "mix:3:tools",
      values: ["import"],
      isStringSelectMenu: () => true,
    };
    await interactions.handle(selectImport as unknown as Interaction);
    expect(selectImport.showModal).toHaveBeenCalledOnce();

    const submitImport = {
      ...makeBase(),
      customId: "mix:3:import:90001",
      isModalSubmit: () => true,
      fields: {
        getTextInputValue: (k: string) =>
          k === "urls" ? "Track,Artist\nSong 1,Artist A\nSong 2,Artist B" : "",
      },
    };
    await interactions.handle(submitImport as unknown as Interaction);
    expect(platform.execute).toHaveBeenCalledWith(
      guildId,
      expect.anything(),
      "queue import",
      {
        urls: "Track,Artist\nSong 1,Artist A\nSong 2,Artist B",
        expectedRevision: 3,
      },
      submitImport.id,
    );

    // Selecting 'spotify' from VC panel triggers ephemeral spotify status with Connect button
    const selectSpotify = {
      ...makeBase(),
      customId: "mix:3:tools",
      values: ["spotify"],
      isStringSelectMenu: () => true,
    };
    await interactions.handle(selectSpotify as unknown as Interaction);
    expect(platform.execute).toHaveBeenCalledWith(
      guildId,
      expect.anything(),
      "spotify status",
      {},
      selectSpotify.id,
    );
    expect(selectSpotify.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        components: expect.arrayContaining([expect.anything()]),
      }),
    );

    panels.stop();
    interactions.stop();
  });

  it("handles Spotify OAuth HTTP callback cleanly with no-store headers and escaped HTML", async () => {
    const server = createSpotifyCallbackServer({
      origin: "http://127.0.0.1",
      completeSpotifyOAuth: async ({ code, state }) => {
        if (state !== "good-state") {
          throw new PublicError("Invalid or <expired> state");
        }
        return { message: `Connected Spotify (${code})!` };
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    try {
      const okRes = await fetch(
        `http://127.0.0.1:${port}/auth/spotify/callback?code=tester&state=good-state`,
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("cache-control")).toBe("no-store");
      expect(await okRes.text()).toContain("Spotify Connected");

      const badRes = await fetch(
        `http://127.0.0.1:${port}/auth/spotify/callback?code=x&state=bad`,
      );
      expect(badRes.status).toBe(400);
      const html = await badRes.text();
      expect(html).toContain("&lt;expired&gt;");
      expect(html).not.toContain("<expired>");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
