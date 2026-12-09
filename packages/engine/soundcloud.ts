import { z } from "zod";
import { checkedUrl, type MediaStore } from "./media.js";
import type { SpotifyTokenCache } from "./spotify.js";

export interface SoundCloudTranscoding {
  url: string;
  protocol: "hls" | "progressive";
  mimeType: string;
}

export interface SoundCloudTrack {
  id: number;
  title: string;
  artist: string;
  durationMs: number;
  permalinkUrl: string;
  artwork?: string;
  playbackCount?: number;
  verified?: boolean;
  transcodings: SoundCloudTranscoding[];
}

export interface SoundCloudOptions {
  cache?: SpotifyTokenCache;
  fetchFn?: typeof fetch;
}

const SOUNDCLOUD_HOSTS = new Set([
  "soundcloud.com",
  "www.soundcloud.com",
  "m.soundcloud.com",
  "on.soundcloud.com",
]);

const transcodingSchema = z.object({
  url: z.string().url(),
  snipped: z.boolean().optional(),
  format: z
    .object({
      protocol: z.string().optional(),
      mime_type: z.string().optional(),
    })
    .optional(),
});

const rawTrackSchema = z.object({
  kind: z.string().optional(),
  id: z.number().int().positive(),
  title: z.string().min(1).max(300),
  duration: z.number().int().nonnegative().default(0),
  playback_count: z.number().int().nonnegative().nullable().optional(),
  policy: z.string().optional(),
  permalink_url: z.string().url(),
  artwork_url: z.string().url().nullable().optional(),
  user: z
    .object({
      username: z.string().min(1).max(200).optional(),
      verified: z.boolean().optional(),
    })
    .optional(),
  media: z
    .object({
      transcodings: z.array(transcodingSchema).default([]),
    })
    .optional(),
});

const searchSchema = z.object({
  collection: z.array(z.unknown()).default([]),
});

const playlistSchema = z.object({
  kind: z.literal("playlist"),
  tracks: z.array(z.unknown()).default([]),
});

export function isSoundCloudUrl(raw: string): boolean {
  try {
    const u = checkedUrl(raw.trim());
    return SOUNDCLOUD_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function toSoundCloudTrack(raw: unknown): SoundCloudTrack | undefined {
  const parsed = rawTrackSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const t = parsed.data;
  if (t.policy && t.policy !== "ALLOW" && t.policy !== "MONETIZE")
    return undefined;
  const transcodings: SoundCloudTranscoding[] = [];
  for (const tr of t.media?.transcodings ?? []) {
    if (tr.snipped || tr.url.includes("/preview/")) continue;
    const proto = tr.format?.protocol;
    const mime = (tr.format?.mime_type ?? "").toLowerCase();
    if (proto !== "hls" && proto !== "progressive") continue;
    if (!mime.includes("audio/mp4") && !mime.includes("audio/mpeg")) continue;
    transcodings.push({ url: tr.url, protocol: proto, mimeType: mime });
  }
  if (!transcodings.length) return undefined;
  return {
    id: t.id,
    title: t.title,
    artist: t.user?.username ?? "SoundCloud",
    durationMs: t.duration,
    permalinkUrl: t.permalink_url,
    ...(t.artwork_url
      ? { artwork: t.artwork_url.replace("-large.", "-t500x500.") }
      : {}),
    ...(typeof t.playback_count === "number"
      ? { playbackCount: t.playback_count }
      : {}),
    ...(t.user?.verified ? { verified: true } : {}),
    transcodings,
  };
}

function pickTranscoding(
  transcodings: SoundCloudTranscoding[],
): SoundCloudTranscoding | undefined {
  return (
    transcodings.find(
      (t) => t.protocol === "progressive" && t.mimeType.includes("audio/mpeg"),
    ) ??
    transcodings.find(
      (t) => t.protocol === "hls" && t.mimeType.includes("audio/mp4"),
    ) ??
    transcodings.find(
      (t) => t.protocol === "hls" && t.mimeType.includes("audio/mpeg"),
    ) ??
    transcodings[0]
  );
}

export class SoundCloudClient {
  private readonly fetchFn: typeof fetch;
  private clientIdCache: { value: string; expiresAt: number } | null = null;
  private clientIdPromise: Promise<string> | null = null;

  constructor(private readonly opts: SoundCloudOptions = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private async safeFetch(
    rawUrl: string,
    signal?: AbortSignal,
    maxRedirects = 3,
  ): Promise<Response> {
    let current = checkedUrl(rawUrl).href;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const sig = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(12_000)])
        : AbortSignal.timeout(12_000);
      const res = await this.fetchFn(current, {
        headers: {
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        },
        redirect: "manual",
        signal: sig,
      });
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc) {
        await res.body?.cancel();
        current = checkedUrl(new URL(loc, current).href).href;
        continue;
      }
      return res;
    }
    throw new Error("SoundCloud redirected too many times.");
  }

  private async getClientId(forceRefresh = false): Promise<string> {
    if (
      !forceRefresh &&
      this.clientIdCache &&
      this.clientIdCache.expiresAt > Date.now()
    ) {
      return this.clientIdCache.value;
    }
    if (!forceRefresh && this.opts.cache) {
      const cached = await this.opts.cache
        .get("soundcloud:cid")
        .catch(() => null);
      if (cached && /^[A-Za-z0-9]{20,40}$/.test(cached)) {
        this.clientIdCache = {
          value: cached,
          expiresAt: Date.now() + 6 * 3600_000,
        };
        return cached;
      }
    }
    if (!this.clientIdPromise || forceRefresh) {
      this.clientIdPromise = (async () => {
        for (const pageUrl of [
          "https://soundcloud.com/discover",
          "https://soundcloud.com",
        ]) {
          const res = await this.safeFetch(pageUrl);
          if (!res.ok) {
            await res.body?.cancel();
            continue;
          }
          const html = await res.text();
          const assets = [
            ...html.matchAll(
              /https:\/\/a-v2\.sndcdn\.com\/assets\/[^"'\s]+\.js/g,
            ),
          ].map((m) => m[0]);
          for (const assetUrl of assets.slice(-6).reverse()) {
            const assetRes = await this.safeFetch(assetUrl).catch(() => null);
            if (!assetRes?.ok) {
              await assetRes?.body?.cancel();
              continue;
            }
            const js = await assetRes.text();
            const match = /client_id\s*[:=]\s*"([A-Za-z0-9]{20,40})"/.exec(js);
            if (match?.[1]) {
              const cid = match[1];
              this.clientIdCache = {
                value: cid,
                expiresAt: Date.now() + 6 * 3600_000,
              };
              await this.opts.cache
                ?.set("soundcloud:cid", cid, 6 * 3600)
                .catch(() => {});
              return cid;
            }
          }
        }
        throw new Error("Unable to initialize SoundCloud API client.");
      })().finally(() => {
        this.clientIdPromise = null;
      });
    }
    return this.clientIdPromise;
  }

  private async apiGet(
    endpoint: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    let refreshed = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const cid = await this.getClientId(refreshed);
      const url = new URL(endpoint, "https://api-v2.soundcloud.com");
      if (url.hostname !== "api-v2.soundcloud.com") {
        throw new Error("Invalid SoundCloud API host.");
      }
      url.searchParams.set("client_id", cid);
      const res = await this.safeFetch(url.href, signal);
      if ((res.status === 401 || res.status === 403) && !refreshed) {
        await res.body?.cancel();
        this.clientIdCache = null;
        refreshed = true;
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`SoundCloud API returned HTTP ${res.status}.`);
      }
      return await res.json();
    }
    throw new Error("SoundCloud API authorization failed.");
  }

  async search(
    query: string,
    limit = 10,
    signal?: AbortSignal,
  ): Promise<SoundCloudTrack[]> {
    const raw = await this.apiGet(
      `/search/tracks?q=${encodeURIComponent(query)}&limit=${Math.max(1, Math.min(25, limit))}`,
      signal,
    );
    const parsed = searchSchema.safeParse(raw);
    if (!parsed.success) return [];
    const tracks: SoundCloudTrack[] = [];
    for (const item of parsed.data.collection) {
      const tr = toSoundCloudTrack(item);
      if (tr) tracks.push(tr);
    }
    return tracks;
  }

  async resolveUrl(
    rawUrl: string,
    maxTracks = 100,
    signal?: AbortSignal,
  ): Promise<SoundCloudTrack[]> {
    const clean = checkedUrl(rawUrl).href;
    const raw = await this.apiGet(
      `/resolve?url=${encodeURIComponent(clean)}`,
      signal,
    );
    const single = toSoundCloudTrack(raw);
    if (single) return [single];

    const list = playlistSchema.safeParse(raw);
    if (!list.success || !list.data.tracks.length) return [];

    const sliced = list.data.tracks.slice(0, maxTracks);
    const resolvedById = new Map<number, SoundCloudTrack>();
    const missingIds: number[] = [];
    for (const entry of sliced) {
      const tr = toSoundCloudTrack(entry);
      if (tr) {
        resolvedById.set(tr.id, tr);
      } else if (
        entry &&
        typeof entry === "object" &&
        "id" in entry &&
        typeof (entry as { id?: unknown }).id === "number"
      ) {
        missingIds.push((entry as { id: number }).id);
      }
    }

    if (missingIds.length) {
      for (let i = 0; i < missingIds.length; i += 50) {
        const chunk = missingIds.slice(i, i + 50);
        const batchRaw = await this.apiGet(
          `/tracks?ids=${chunk.join(",")}`,
          signal,
        ).catch(() => []);
        if (Array.isArray(batchRaw)) {
          for (const item of batchRaw) {
            const tr = toSoundCloudTrack(item);
            if (tr) resolvedById.set(tr.id, tr);
          }
        }
      }
    }

    const ordered: SoundCloudTrack[] = [];
    for (const entry of sliced) {
      const id =
        entry &&
        typeof entry === "object" &&
        "id" in entry &&
        typeof (entry as { id?: unknown }).id === "number"
          ? (entry as { id: number }).id
          : undefined;
      if (id !== undefined) {
        const tr = resolvedById.get(id);
        if (tr) ordered.push(tr);
      }
    }
    return ordered;
  }

  async acquireTrackAudio(
    track: SoundCloudTrack,
    media: MediaStore,
    signal?: AbortSignal,
  ): Promise<string> {
    const trans = pickTranscoding(track.transcodings);
    if (!trans) throw new Error("No playable SoundCloud stream format found.");

    const isMp4 = trans.mimeType.includes("audio/mp4");
    const ext = isMp4 ? "m4a" : "mp3";
    const cacheKey = `sc:${track.id}:${trans.protocol}:${ext}`;
    const hit = await media.cachedPath(cacheKey, ext);
    if (hit) return hit;

    const resolved = (await this.apiGet(trans.url, signal)) as {
      url?: string;
    };
    if (!resolved?.url) {
      throw new Error("SoundCloud stream URL unavailable.");
    }
    const streamUrl = checkedUrl(resolved.url).href;

    if (trans.protocol === "progressive") {
      const res = await this.safeFetch(streamUrl, signal);
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error("Failed to download SoundCloud track.");
      }
      const buf = Buffer.from(await res.arrayBuffer());
      return media.storeStreamedAudio(cacheKey, buf, {
        remuxMp4: false,
        ext: "mp3",
      });
    }

    const m3u8Res = await this.safeFetch(streamUrl, signal);
    if (!m3u8Res.ok) {
      await m3u8Res.body?.cancel();
      throw new Error("Failed to load SoundCloud playlist stream.");
    }
    const m3u8 = await m3u8Res.text();
    if (/#EXT-X-KEY:/i.test(m3u8) && !/#EXT-X-KEY:METHOD=NONE/i.test(m3u8)) {
      throw new Error("DRM-protected SoundCloud tracks cannot be played.");
    }
    const mapMatch = /#EXT-X-MAP:URI="([^"]+)"/i.exec(m3u8);
    const segmentUrls: string[] = [];
    if (mapMatch?.[1]) {
      segmentUrls.push(checkedUrl(new URL(mapMatch[1], streamUrl).href).href);
    }
    for (const line of m3u8.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      segmentUrls.push(checkedUrl(new URL(trimmed, streamUrl).href).href);
    }
    if (!segmentUrls.length || segmentUrls.length > 400) {
      throw new Error("Unsupported SoundCloud stream segment structure.");
    }

    const buffers = new Array<Buffer>(segmentUrls.length);
    let totalBytes = 0;
    let cursor = 0;
    const workers = Math.min(6, segmentUrls.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (cursor < segmentUrls.length) {
          if (signal?.aborted) throw new Error("Playback load aborted.");
          const idx = cursor++;
          const segRes = await this.safeFetch(segmentUrls[idx]!, signal);
          if (!segRes.ok) {
            await segRes.body?.cancel();
            throw new Error("SoundCloud audio segment unavailable.");
          }
          const buf = Buffer.from(await segRes.arrayBuffer());
          totalBytes += buf.length;
          if (totalBytes > media.maxFileBytes) {
            throw new Error(
              "SoundCloud track exceeds server media size limit.",
            );
          }
          buffers[idx] = buf;
        }
      }),
    );

    return media.storeStreamedAudio(cacheKey, Buffer.concat(buffers), {
      remuxMp4: isMp4,
      ext,
    });
  }
}
