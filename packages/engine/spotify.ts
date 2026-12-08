import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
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
  scope?: string;
}
export interface SpotifyProfile {
  id: string;
  displayName?: string;
  product?: string;
}
export interface SpotifyOptions {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  market?: string;
  cache?: SpotifyTokenCache;
  fetchFn?: typeof fetch;
}

export type SpotifyErrorKind =
  | "config"
  | "auth_required"
  | "token_invalid"
  | "restricted"
  | "not_found"
  | "rate_limit"
  | "upstream";

export class SpotifyApiError extends Error {
  constructor(
    readonly status: number,
    readonly kind: SpotifyErrorKind,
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
  duration_ms: z.number().int().nonnegative().nullable().optional(),
  explicit: z.boolean().nullable().optional(),
  is_playable: z.boolean().nullable().optional(),
  external_ids: z
    .object({ isrc: z.string().nullable().optional() })
    .nullable()
    .optional(),
  album: z
    .object({ name: z.string().max(300).nullable().optional() })
    .nullable()
    .optional(),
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
const spProfile = z.object({
  id: z.string().min(1).max(120),
  display_name: z.string().max(200).nullable().optional(),
  product: z.string().max(64).nullable().optional(),
});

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
  const trimmed = input
    .trim()
    .replace(/^<(.+)>$/, "$1")
    .trim();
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
    /^\/(?:intl-[a-z-]+\/)?(track|album|playlist|artist)\/([A-Za-z0-9]{22})\/?$/i.exec(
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
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(secret, "utf8"),
      Buffer.from("rainfall-spotify-token-v1", "utf8"),
      Buffer.from("aes-256-gcm", "utf8"),
      32,
    ),
  );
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
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    if (!res.ok) return null;
    throw new SpotifyApiError(
      502,
      "upstream",
      "Spotify returned an unexpected response format.",
    );
  }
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
    scope = "playlist-read-private playlist-read-collaborative user-read-private",
    showDialog = false,
  ): string {
    if (!this.opts.clientId || !this.opts.redirectUri) {
      throw new SpotifyApiError(
        400,
        "config",
        "Spotify user OAuth is not configured on this server.",
      );
    }
    const url = new URL("https://accounts.spotify.com/authorize");
    const params = new URLSearchParams({
      response_type: "code",
      client_id: this.opts.clientId,
      scope,
      redirect_uri: this.opts.redirectUri,
      state,
      code_challenge_method: "S256",
      code_challenge: codeChallenge,
    });
    if (showDialog) params.set("show_dialog", "true");
    url.search = params.toString();
    return url.href;
  }

  async exchangeCode(
    code: string,
    codeVerifier: string,
  ): Promise<SpotifyUserTokens> {
    if (!this.opts.clientId || !this.opts.redirectUri) {
      throw new SpotifyApiError(
        400,
        "config",
        "Spotify OAuth is not configured on this server.",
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
        res.status >= 500 ? "upstream" : "token_invalid",
        res.status >= 500
          ? "Spotify authorization service is temporarily unavailable."
          : "Spotify authorization code was rejected or expired. Run /spotify connect again.",
      );
    }
    return {
      accessToken: json.data.access_token,
      refreshToken: json.data.refresh_token,
      expiresAt: Date.now() + Math.max(30, json.data.expires_in - 60) * 1000,
      ...(json.data.scope ? { scope: json.data.scope } : {}),
    };
  }

  async refreshUserToken(refreshToken: string): Promise<SpotifyUserTokens> {
    if (!this.opts.clientId) {
      throw new SpotifyApiError(
        400,
        "config",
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
        res.status >= 500 ? "upstream" : "token_invalid",
        res.status >= 500
          ? "Spotify token refresh failed temporarily. Try again shortly."
          : "Your Spotify session expired or access was revoked. Run /spotify connect to re-link your account.",
      );
    }
    return {
      accessToken: json.data.access_token,
      refreshToken: json.data.refresh_token ?? refreshToken,
      expiresAt: Date.now() + Math.max(30, json.data.expires_in - 60) * 1000,
      ...(json.data.scope ? { scope: json.data.scope } : {}),
    };
  }

  async fetchProfile(
    userAccessToken: string,
    signal?: AbortSignal,
  ): Promise<SpotifyProfile> {
    const raw = await this.apiGet("/me", userAccessToken, signal);
    const parsed = spProfile.safeParse(raw);
    if (!parsed.success) {
      throw new SpotifyApiError(
        502,
        "upstream",
        "Unexpected Spotify profile response.",
      );
    }
    return {
      id: parsed.data.id,
      ...(parsed.data.display_name
        ? { displayName: parsed.data.display_name }
        : {}),
      ...(parsed.data.product ? { product: parsed.data.product } : {}),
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
        400,
        "config",
        "Spotify API credentials are not configured on this server.",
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
            res.status >= 500 ? "upstream" : "token_invalid",
            "Spotify API app authentication failed.",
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
        if (res.status === 401) {
          throw new SpotifyApiError(
            401,
            userAccessToken ? "token_invalid" : "auth_required",
            userAccessToken
              ? "Your Spotify authorization expired or was revoked. Run /spotify connect to re-link your account."
              : url.pathname.includes("/playlists/")
                ? "This Spotify playlist requires linking your Spotify account with /spotify connect, or importing a CSV/TXT playlist via /queue import or the panel."
                : "Spotify user authentication is required for this resource. Run /spotify connect first.",
          );
        }
        if (res.status === 403) {
          throw new SpotifyApiError(
            403,
            "restricted",
            url.pathname.includes("/playlists/") && !userAccessToken
              ? "This Spotify playlist is private or restricted by Spotify API policy. Run /spotify connect if you own or collaborate on it, or import a CSV or TXT file in /queue import or the control panel."
              : url.pathname.includes("/playlists/") || Boolean(userAccessToken)
                ? "Spotify API policy denied access to this playlist (HTTP 403). In Spotify Development Mode, only playlists you own or collaborate on with an allowlisted Spotify account can be fetched via API. For third-party or editorial playlists, import a CSV or TXT file in /queue import or the control panel."
                : "This Spotify resource is restricted by Spotify API access policy.",
          );
        }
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
    // Playlist resolution uses /playlists/{id}/items (tries Client Credentials for public playlists; user OAuth required for private/restricted playlists).
    if (!this.configured) {
      throw new SpotifyApiError(
        400,
        "config",
        "Spotify API credentials are not configured on this server.",
      );
    }
    const out: SpotifyCredit[] = [];
    const seen = new Set<string>();
    let next: string | null =
      `/playlists/${target.id}/items?limit=50&market=${this.market}`;
    while (next && out.length < cap) {
      if (seen.has(next)) break;
      seen.add(next);
      let pageRaw: unknown;
      try {
        pageRaw = await this.apiGet(next, userAccessToken, signal);
      } catch (err) {
        if (err instanceof SpotifyApiError && err.status === 404) {
          if (target.id.startsWith("37i9dQZF")) {
            throw new SpotifyApiError(
              404,
              "restricted",
              "Spotify restricts official curated/algorithmic playlists (such as Daily Mix or Today's Top Hits) from API access. Import a CSV or TXT tracklist via /queue import or the control panel, or play a public user playlist.",
            );
          }
          if (!userAccessToken) {
            throw new SpotifyApiError(
              404,
              "restricted",
              "This Spotify playlist could not be loaded without sign-in (it may be private or removed). Run /spotify connect if you own or collaborate on it, or import a CSV or TXT file via /queue import or the panel.",
            );
          }
        }
        throw err;
      }
      const page = spPage.parse(pageRaw);
      for (const entry of page.items) {
        if (!entry || typeof entry !== "object") continue;
        const row = entry as {
          is_local?: boolean;
          item?: unknown;
          track?: unknown;
        };
        if (row.is_local === true) continue;
        const rawCandidate = row.item ?? row.track ?? entry;
        if (
          rawCandidate &&
          typeof rawCandidate === "object" &&
          "type" in rawCandidate &&
          typeof (rawCandidate as { type?: unknown }).type === "string" &&
          (rawCandidate as { type: string }).type !== "track"
        ) {
          continue;
        }
        const candidate = spTrack.safeParse(rawCandidate);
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
        "This Spotify playlist has no playable tracks.",
      );
    }
    return out;
  }
}
