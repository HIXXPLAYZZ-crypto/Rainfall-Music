import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import type { Credit } from "./catalog.js";
import { checkedUrl } from "./media.js";

export type SpotifyKind = "track" | "album" | "playlist" | "artist";
export interface SpotifyTarget {
  kind: SpotifyKind;
  id: string;
  canonicalUrl: string;
}
export interface SpotifyCredit extends Credit {
  album?: string;
  explicit?: boolean;
}
export interface SpotifyTokenCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}
export interface SpotifyUserTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}
export interface SpotifyOptions {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  market?: string;
  cache?: SpotifyTokenCache;
  fetchFn?: typeof fetch;
}

export class SpotifyApiError extends Error {
  constructor(
    readonly status: number,
    readonly kind:
      "auth" | "restricted" | "not_found" | "rate_limit" | "upstream",
    message: string,
  ) {
    super(message);
    this.name = "SpotifyApiError";
  }
}

const tokenSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.number().int().positive().max(86400).default(3600),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
});

const spArtist = z.object({ name: z.string().min(1).max(200) });
const spTrack = z.object({
  name: z.string().min(1).max(300),
  duration_ms: z.number().int().nonnegative().optional(),
  explicit: z.boolean().optional(),
  is_playable: z.boolean().optional(),
  external_ids: z.object({ isrc: z.string().optional() }).optional(),
  album: z.object({ name: z.string().max(300).optional() }).optional(),
  artists: z.array(spArtist).min(1),
});
const spAlbum = z.object({
  name: z.string().max(300).optional(),
  tracks: z
    .object({
      items: z.array(spTrack),
      next: z.string().nullable().optional(),
      total: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
const spPage = z.object({
  items: z.array(z.unknown()),
  next: z.string().nullable().optional(),
});
const spSearch = z.object({
  tracks: z.object({ items: z.array(spTrack) }).optional(),
});
const spArtistObj = z.object({ name: z.string().min(1).max(200) });
const spTopTracks = z.object({ tracks: z.array(spTrack) });

const SHORT_HOSTS = new Set(["spotify.link", "spoti.fi"]);
const TARGET_HOSTS = new Set(["open.spotify.com", "play.spotify.com"]);

export function isShortSpotifyUrl(input: string): boolean {
  if (!/^https?:/i.test(input)) return false;
  try {
    return SHORT_HOSTS.has(checkedUrl(input).hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function parseSpotifyTarget(input: string): SpotifyTarget | undefined {
  const trimmed = input.trim();
  const uri = /^spotify:(track|album|playlist|artist):([A-Za-z0-9]{22})$/i.exec(
    trimmed,
  );
  if (uri) {
    const kind = uri[1]!.toLowerCase() as SpotifyKind;
    const id = uri[2]!;
    return {
      kind,
      id,
      canonicalUrl: `https://open.spotify.com/${kind}/${id}`,
    };
  }
  if (!/^https?:/i.test(trimmed)) return undefined;
  let u: URL;
  try {
    u = checkedUrl(trimmed);
  } catch {
    return undefined;
  }
  const host = u.hostname.toLowerCase();
  if (!TARGET_HOSTS.has(host)) return undefined;
  const m =
    /^\/(?:intl-[a-z-]+\/)?(track|album|playlist|artist)\/([A-Za-z0-9]{22})$/i.exec(
      u.pathname,
    );
  if (!m) return undefined;
  const kind = m[1]!.toLowerCase() as SpotifyKind;
  const id = m[2]!;
  return {
    kind,
    id,
    canonicalUrl: `https://open.spotify.com/${kind}/${id}`,
  };
}

function keyBytes(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

export function sealSpotifyToken(secret: string, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(secret), iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString("base64url");
}

export function openSpotifyToken(secret: string, sealed: string): string {
  const raw = Buffer.from(sealed, "base64url");
  if (raw.length < 29) throw new Error("Invalid sealed token payload.");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const enc = raw.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", keyBytes(secret), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString(
    "utf8",
  );
}

function toCredit(
  item: z.infer<typeof spTrack>,
  albumFallback?: string,
): SpotifyCredit {
  const isrc = item.external_ids?.isrc?.replace(/-/g, "").toUpperCase();
  return {
    title: item.name,
    artist: item.artists.map((a) => a.name).join(", "),
    ...(typeof item.duration_ms === "number"
      ? { length: item.duration_ms }
      : {}),
    ...(isrc ? { isrc } : {}),
    ...(item.album?.name || albumFallback
      ? { album: item.album?.name ?? albumFallback }
      : {}),
    ...(typeof item.explicit === "boolean" ? { explicit: item.explicit } : {}),
  };
}

async function readJsonLimited(
  res: Response,
  limit = 2_097_152,
): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  let total = 0;
  const parts: Uint8Array[] = [];
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    total += chunk.value.length;
    if (total > limit) {
      await reader.cancel();
      throw new SpotifyApiError(
        502,
        "upstream",
        "Spotify metadata response exceeds limit.",
      );
    }
    parts.push(chunk.value);
  }
  if (!total) return null;
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

export class SpotifyClient {
  private readonly fetchFn: typeof fetch;
  private readonly market: string;
  private memoryToken: { value: string; expiresAt: number } | null = null;
  private tokenPromise: Promise<string> | null = null;

  constructor(private readonly opts: SpotifyOptions) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.market = /^[A-Z]{2}$/.test(opts.market ?? "") ? opts.market! : "IN";
  }

  get configured(): boolean {
    return Boolean(this.opts.clientId && this.opts.clientSecret);
  }

  get oauthConfigured(): boolean {
    return Boolean(
      this.opts.clientId && this.opts.clientSecret && this.opts.redirectUri,
    );
  }

  authorizeUrl(
    state: string,
    codeChallenge: string,
    scope = "playlist-read-private playlist-read-collaborative",
  ): string {
    if (!this.opts.clientId || !this.opts.redirectUri) {
      throw new SpotifyApiError(
        400,
        "auth",
        "Spotify user OAuth is not configured on this server.",
      );
    }
    const url = new URL("https://accounts.spotify.com/authorize");
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: this.opts.clientId,
      scope,
      redirect_uri: this.opts.redirectUri,
      state,
      code_challenge_method: "S256",
      code_challenge: codeChallenge,
    }).toString();
    return url.href;
  }

  async exchangeCode(
    code: string,
    codeVerifier: string,
  ): Promise<SpotifyUserTokens> {
    if (!this.opts.clientId || !this.opts.redirectUri) {
      throw new SpotifyApiError(
        400,
        "auth",
        "Spotify OAuth is not configured.",
      );
    }
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
    };
    if (this.opts.clientSecret) {
      headers.authorization =
        "Basic " +
        Buffer.from(this.opts.clientId + ":" + this.opts.clientSecret).toString(
          "base64",
        );
    }
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.opts.redirectUri,
      client_id: this.opts.clientId,
      code_verifier: codeVerifier,
    });
    const res = await this.fetchFn("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers,
      body: body.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    const json = tokenSchema.safeParse(await readJsonLimited(res));
    if (!res.ok || !json.success) {
      throw new SpotifyApiError(
        res.status || 401,
        "auth",
        "Spotify authorization failed.",
      );
    }
    return {
      accessToken: json.data.access_token,
      refreshToken: json.data.refresh_token,
      expiresAt: Date.now() + Math.max(30, json.data.expires_in - 60) * 1000,
    };
  }

  async refreshUserToken(refreshToken: string): Promise<SpotifyUserTokens> {
    if (!this.opts.clientId) {
      throw new SpotifyApiError(
        400,
        "auth",
        "Spotify client is not configured.",
      );
    }
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
    };
    if (this.opts.clientSecret) {
      headers.authorization =
        "Basic " +
        Buffer.from(this.opts.clientId + ":" + this.opts.clientSecret).toString(
          "base64",
        );
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: this.opts.clientId,
    });
    const res = await this.fetchFn("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers,
      body: body.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    const json = tokenSchema.safeParse(await readJsonLimited(res));
    if (!res.ok || !json.success) {
      throw new SpotifyApiError(
        res.status || 401,
        "auth",
        "Spotify session expired. Reconnect Spotify.",
      );
    }
    return {
      accessToken: json.data.access_token,
      refreshToken: json.data.refresh_token ?? refreshToken,
      expiresAt: Date.now() + Math.max(30, json.data.expires_in - 60) * 1000,
    };
  }

  async expandShortUrl(raw: string): Promise<SpotifyTarget | undefined> {
    let current = checkedUrl(raw);
    if (!SHORT_HOSTS.has(current.hostname.toLowerCase())) return undefined;
    for (let hop = 0; hop < 3; hop++) {
      const res = await this.fetchFn(current.href, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(3500),
      });
      await res.body?.cancel();
      const loc = res.headers.get("location");
      if (!loc || res.status < 300 || res.status >= 400) break;
      const next = checkedUrl(new URL(loc, current.href).href);
      const parsed = parseSpotifyTarget(next.href);
      if (parsed) return parsed;
      const host = next.hostname.toLowerCase();
      if (
        !SHORT_HOSTS.has(host) &&
        !host.endsWith(".spotify.link") &&
        host !== "spotify.app.link"
      ) {
        return undefined;
      }
      current = next;
    }
    return undefined;
  }

  private cacheKey(): string {
    return (
      "spotify:cc:" +
      createHash("sha256")
        .update(this.opts.clientId ?? "")
        .digest("hex")
        .slice(0, 12)
    );
  }

  private async clientToken(forceRefresh = false): Promise<string> {
    if (!this.opts.clientId || !this.opts.clientSecret) {
      throw new SpotifyApiError(
        401,
        "auth",
        "Spotify API credentials are not configured.",
      );
    }
    if (
      !forceRefresh &&
      this.memoryToken &&
      this.memoryToken.expiresAt > Date.now()
    ) {
      return this.memoryToken.value;
    }
    if (!forceRefresh && this.opts.cache) {
      try {
        const cached = await this.opts.cache.get(this.cacheKey());
        if (cached) {
          const parsed = JSON.parse(cached) as {
            value: string;
            expiresAt: number;
          };
          if (parsed.value && parsed.expiresAt > Date.now() + 10_000) {
            this.memoryToken = parsed;
            return parsed.value;
          }
        }
      } catch {
        // Ignore transient cache errors and fetch fresh token cleanly.
      }
    }
    if (!this.tokenPromise || forceRefresh) {
      this.tokenPromise = (async () => {
        const auth = Buffer.from(
          this.opts.clientId + ":" + this.opts.clientSecret,
        ).toString("base64");
        const res = await this.fetchFn(
          "https://accounts.spotify.com/api/token",
          {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              authorization: "Basic " + auth,
            },
            body: "grant_type=client_credentials",
            redirect: "error",
            signal: AbortSignal.timeout(6000),
          },
        );
        const parsed = tokenSchema.safeParse(await readJsonLimited(res));
        if (!res.ok || !parsed.success) {
          throw new SpotifyApiError(
            res.status || 401,
            "auth",
            "Spotify API authentication failed.",
          );
        }
        const ttl = Math.max(30, parsed.data.expires_in - 60);
        const entry = {
          value: parsed.data.access_token,
          expiresAt: Date.now() + ttl * 1000,
        };
        this.memoryToken = entry;
        if (this.opts.cache) {
          await this.opts.cache
            .set(this.cacheKey(), JSON.stringify(entry), ttl)
            .catch(() => {});
        }
        return entry.value;
      })().finally(() => {
        this.tokenPromise = null;
      });
    }
    return this.tokenPromise;
  }

  private async apiGet(
    pathOrUrl: string,
    userAccessToken?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const url = pathOrUrl.startsWith("https://")
      ? new URL(pathOrUrl)
      : new URL("https://api.spotify.com/v1" + pathOrUrl);
    if (url.hostname !== "api.spotify.com" || url.protocol !== "https:") {
      throw new SpotifyApiError(
        400,
        "upstream",
        "Invalid Spotify API endpoint.",
      );
    }
    let refreshed = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const token = userAccessToken ?? (await this.clientToken(refreshed));
      const sig = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(6000)])
        : AbortSignal.timeout(6000);
      const res = await this.fetchFn(url.href, {
        headers: { authorization: "Bearer " + token },
        redirect: "error",
        signal: sig,
      });
      if (res.status === 401 && !userAccessToken && !refreshed) {
        await res.body?.cancel();
        this.memoryToken = null;
        refreshed = true;
        continue;
      }
      if (res.status === 429 && attempt < 2) {
        await res.body?.cancel();
        const retrySec = Number(res.headers.get("retry-after") ?? "1");
        const delayMs = Math.min(
          3000,
          Math.max(250, (Number.isFinite(retrySec) ? retrySec : 1) * 1000),
        );
        await wait(delayMs, undefined, { signal });
        continue;
      }
      if (
        (res.status === 502 || res.status === 503 || res.status === 504) &&
        attempt < 2
      ) {
        await res.body?.cancel();
        await wait(300 * 2 ** attempt, undefined, { signal });
        continue;
      }
      const data = await readJsonLimited(res);
      if (!res.ok) {
        if (res.status === 404)
          throw new SpotifyApiError(
            404,
            "not_found",
            "Spotify item was not found.",
          );
        if (res.status === 429)
          throw new SpotifyApiError(
            429,
            "rate_limit",
            "Spotify API is rate-limited. Try again shortly.",
          );
        if (res.status === 401 || res.status === 403)
          throw new SpotifyApiError(
            res.status,
            "restricted",
            "This Spotify resource is restricted by Spotify API access policy.",
          );
        throw new SpotifyApiError(
          res.status,
          "upstream",
          "Spotify metadata lookup failed.",
        );
      }
      return data;
    }
    throw new SpotifyApiError(
      503,
      "upstream",
      "Spotify metadata service is temporarily unavailable.",
    );
  }

  async resolve(
    target: SpotifyTarget,
    maxTracks = 250,
    userAccessToken?: string,
    signal?: AbortSignal,
  ): Promise<SpotifyCredit[]> {
    const cap = Math.max(1, Math.min(500, maxTracks));
    if (target.kind === "track") {
      const raw = await this.apiGet(
        `/tracks/${target.id}?market=${this.market}`,
        userAccessToken,
        signal,
      );
      const parsed = spTrack.parse(raw);
      return [toCredit(parsed)];
    }
    if (target.kind === "album") {
      const albumRaw = await this.apiGet(
        `/albums/${target.id}?market=${this.market}`,
        userAccessToken,
        signal,
      );
      const album = spAlbum.parse(albumRaw);
      const out: SpotifyCredit[] = [];
      const items = album.tracks?.items ?? [];
      let next = album.tracks?.next ?? null;
      for (const item of items) {
        if (item.is_playable === false) continue;
        out.push(toCredit(item, album.name));
        if (out.length >= cap) return out;
      }
      while (next && out.length < cap) {
        const pageRaw = await this.apiGet(next, userAccessToken, signal);
        const page = spPage.parse(pageRaw);
        for (const rawItem of page.items) {
          const item = spTrack.safeParse(rawItem);
          if (!item.success || item.data.is_playable === false) continue;
          out.push(toCredit(item.data, album.name));
          if (out.length >= cap) return out;
        }
        next = page.next ?? null;
      }
      if (!out.length) {
        throw new SpotifyApiError(
          404,
          "not_found",
          "This Spotify album has no playable tracks.",
        );
      }
      return out;
    }
    if (target.kind === "artist") {
      const artistRaw = await this.apiGet(
        `/artists/${target.id}`,
        userAccessToken,
        signal,
      );
      const artist = spArtistObj.parse(artistRaw);
      let tracks: z.infer<typeof spTrack>[] = [];
      try {
        const topRaw = await this.apiGet(
          `/artists/${target.id}/top-tracks?market=${this.market}`,
          userAccessToken,
          signal,
        );
        tracks = spTopTracks.parse(topRaw).tracks;
      } catch (err) {
        if (
          !(err instanceof SpotifyApiError) ||
          (err.status !== 403 && err.status !== 401)
        ) {
          throw err;
        }
        const searchRaw = await this.apiGet(
          `/search?q=${encodeURIComponent(`artist:"${artist.name}"`)}&type=track&limit=${Math.min(20, cap)}&market=${this.market}`,
          userAccessToken,
          signal,
        );
        tracks = spSearch.parse(searchRaw).tracks?.items ?? [];
      }
      const out = tracks
        .filter((t) => t.is_playable !== false)
        .slice(0, cap)
        .map((t) => toCredit(t));
      if (!out.length) {
        throw new SpotifyApiError(
          404,
          "not_found",
          "No Spotify tracks were found for this artist.",
        );
      }
      return out;
    }
    // Playlist resolution uses /playlists/{id}/items (user OAuth required on Dev Mode).
    const out: SpotifyCredit[] = [];
    let next: string | null =
      `/playlists/${target.id}/items?limit=50&market=${this.market}`;
    while (next && out.length < cap) {
      const pageRaw = await this.apiGet(next, userAccessToken, signal);
      const page = spPage.parse(pageRaw);
      for (const entry of page.items) {
        const row = entry as { track?: unknown; item?: unknown };
        const candidate = spTrack.safeParse(row?.track ?? row?.item ?? entry);
        if (!candidate.success || candidate.data.is_playable === false)
          continue;
        out.push(toCredit(candidate.data));
        if (out.length >= cap) return out;
      }
      next = page.next ?? null;
    }
    if (!out.length) {
      throw new SpotifyApiError(
        404,
        "not_found",
        "This Spotify playlist has no importable tracks.",
      );
    }
    return out;
  }
}
