import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import type { Track } from "./state.js";
import { checkedUrl } from "./media.js";

export interface Credit {
  title: string;
  artist: string;
  length?: number;
  isrc?: string;
  album?: string;
  explicit?: boolean;
}

export type CatalogKey = { isrc: string } | { resource: string };

const mbid = z.string().uuid();
const recording = z.object({
  title: z.string().min(1).max(300),
  "artist-credit": z.array(
    z.object({ name: z.string(), joinphrase: z.string().optional() }),
  ),
  length: z.number().nullish(),
  isrcs: z.array(z.string()).optional(),
});
const recordingList = z.object({ recordings: z.array(recording) });
const relations = z.object({
  relations: z.array(
    z.object({ recording: z.object({ id: mbid }).optional() }),
  ),
});

const deezerTrack = z.object({
  title: z.string().min(1).max(300),
  duration: z.number().int().nonnegative().optional(),
  isrc: z.string().optional(),
  artist: z.object({ name: z.string().min(1).max(200) }),
});
const deezerCollection = z.object({
  tracks: z.object({ data: z.array(deezerTrack).max(100) }),
});
const itunesResponse = z.object({
  results: z.array(
    z.object({
      wrapperType: z.string().optional(),
      kind: z.string().optional(),
      trackName: z.string().max(300).optional(),
      artistName: z.string().max(200).optional(),
      trackTimeMillis: z.number().int().nonnegative().optional(),
    }),
  ),
});
const spotifyOEmbed = z.object({
  title: z.string().min(1).max(300),
  author_name: z.string().max(200).optional(),
});

export function catalogKey(text: string): CatalogKey | undefined {
  const code = text
    .replace(/^isrc:\s*/i, "")
    .replace(/-/g, "")
    .toUpperCase();
  if (/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(code)) return { isrc: code };
  const spUri =
    /^spotify:(track|album|playlist|artist):([A-Za-z0-9]{22})$/i.exec(
      text.trim(),
    );
  if (spUri) {
    return {
      resource: `https://open.spotify.com/${spUri[1]!.toLowerCase()}/${spUri[2]!}`,
    };
  }
  if (!/^https?:/i.test(text)) return;
  const u = checkedUrl(text);
  const p = u.pathname;
  const host = u.hostname.toLowerCase();
  if (host === "open.spotify.com" || host === "play.spotify.com") {
    const m =
      /^\/(?:intl-[a-z-]+\/)?(track|album|playlist|artist)\/([A-Za-z0-9]{22})$/i.exec(
        p,
      );
    if (m)
      return {
        resource: `https://open.spotify.com/${m[1]!.toLowerCase()}/${m[2]!}`,
      };
  }
  if (["deezer.com", "www.deezer.com"].includes(host)) {
    const m = /^\/(?:[a-z]{2}\/)?(track|album|playlist)\/(\d+)$/.exec(p);
    if (m) return { resource: `https://www.deezer.com/${m[1]}/${m[2]}` };
  }
  if (host === "music.apple.com") {
    const m = /^\/[a-z]{2}\/(album|song)\/[\w%.-]+\/(\d+)$/.exec(p);
    if (m) {
      const track = u.searchParams.get("i");
      if (track && /^\d+$/.test(track))
        return { resource: `https://music.apple.com${p}?i=${track}` };
      if (p.includes("/song/") || m[1] === "album")
        return { resource: `https://music.apple.com${p}` };
    }
  }
  return undefined;
}

function parseResource(resource: string):
  | {
      kind: "track" | "album" | "playlist";
      provider: "spotify" | "deezer" | "apple";
      id: string;
    }
  | undefined {
  const u = new URL(resource);
  const p = u.pathname;
  if (u.hostname === "open.spotify.com") {
    const m = /^\/(track|album|playlist)\/([A-Za-z0-9]{22})$/.exec(p);
    if (m)
      return {
        kind: m[1] as "track" | "album" | "playlist",
        provider: "spotify",
        id: m[2]!,
      };
  }
  if (u.hostname === "www.deezer.com") {
    const m = /^\/(track|album|playlist)\/(\d+)$/.exec(p);
    if (m)
      return {
        kind: m[1] as "track" | "album" | "playlist",
        provider: "deezer",
        id: m[2]!,
      };
  }
  if (u.hostname === "music.apple.com") {
    const m = /^\/[a-z]{2}\/(album|song)\/[\w%.-]+\/(\d+)$/.exec(p);
    if (m) {
      const track = u.searchParams.get("i");
      if (track && /^\d+$/.test(track))
        return { kind: "track", provider: "apple", id: track };
      return {
        kind: m[1] === "song" ? "track" : "album",
        provider: "apple",
        id: m[2]!,
      };
    }
  }
  return undefined;
}

async function readBoundedJson(
  res: Response,
  limit = 262144,
): Promise<unknown> {
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(
      res.status === 404
        ? "No recording metadata was available."
        : "The metadata service is unavailable.",
    );
  }
  const reader = res.body?.getReader();
  if (!reader) throw new Error("Missing metadata response.");
  let length = 0;
  const chunks: Uint8Array[] = [];
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    length += part.value.length;
    if (length > limit) {
      await reader.cancel();
      throw new Error("The metadata response exceeds the limit.");
    }
    chunks.push(part.value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export class MusicBrainz {
  private next = 0;
  constructor(private readonly contact: string) {
    if (!contact || contact.length > 180 || /[\s\p{C}()]/u.test(contact)) {
      throw new Error("Provide a valid MusicBrainz operator contact.");
    }
  }
  private userAgent() {
    return "RainfallMusicDiscord/1.0 (" + this.contact + ")";
  }
  private async get(
    path: string,
    params: Record<string, string>,
  ): Promise<unknown> {
    const delay = Math.max(0, this.next - Date.now());
    if (delay > 4000)
      throw new Error("Metadata lookup is busy. Try again shortly.");
    this.next = Date.now() + delay + 1100;
    if (delay) await wait(delay);
    const url = new URL("https://musicbrainz.org/ws/2/" + path);
    url.search = new URLSearchParams({ ...params, fmt: "json" }).toString();
    const response = await fetch(url, {
      headers: { "User-Agent": this.userAgent(), Accept: "application/json" },
      signal: AbortSignal.timeout(3500),
      redirect: "error",
    });
    return readBoundedJson(response);
  }
  private async fetchJson(url: URL): Promise<unknown> {
    const response = await fetch(url, {
      headers: { "User-Agent": this.userAgent(), Accept: "application/json" },
      signal: AbortSignal.timeout(3500),
      redirect: "error",
    });
    return readBoundedJson(response);
  }
  async lookup(key: CatalogKey): Promise<Credit> {
    const all = await this.lookupMany(key);
    if (!all[0])
      throw new Error("No recording metadata was available for this link.");
    return all[0];
  }
  async lookupMany(key: CatalogKey): Promise<Credit[]> {
    if ("isrc" in key) {
      const matches = recordingList.parse(
        await this.get("isrc/" + key.isrc, { inc: "artist-credits" }),
      );
      const item = matches.recordings[0];
      if (!item)
        throw new Error("No recording metadata was available for this ISRC.");
      return [
        {
          title: item.title,
          artist: item["artist-credit"]
            .map((x) => x.name + (x.joinphrase ?? ""))
            .join(""),
          length: item.length ?? undefined,
          isrc: key.isrc,
        },
      ];
    }
    const parsedResource = parseResource(key.resource);
    if (!parsedResource)
      throw new Error("No recording metadata was available for this link.");
    if (parsedResource.kind === "track") {
      try {
        const linked = relations.parse(
          await this.get("url", {
            resource: key.resource,
            inc: "recording-rels",
          }),
        );
        const id = linked.relations.find((x) => x.recording)?.recording?.id;
        if (id) {
          const item = recording.parse(
            await this.get("recording/" + id, { inc: "artist-credits+isrcs" }),
          );
          return [
            {
              title: item.title,
              artist: item["artist-credit"]
                .map((x) => x.name + (x.joinphrase ?? ""))
                .join(""),
              length: item.length ?? undefined,
              isrc: item.isrcs?.[0],
            },
          ];
        }
      } catch {
        // Fall through to official public metadata endpoint for the supported provider if available.
      }
    }
    if (parsedResource.provider === "deezer") {
      if (parsedResource.kind === "track") {
        const t = deezerTrack.parse(
          await this.fetchJson(
            new URL(`https://api.deezer.com/track/${parsedResource.id}`),
          ),
        );
        return [
          {
            title: t.title,
            artist: t.artist.name,
            length: t.duration ? t.duration * 1000 : undefined,
            isrc: t.isrc,
          },
        ];
      }
      const list = deezerCollection.parse(
        await this.fetchJson(
          new URL(
            `https://api.deezer.com/${parsedResource.kind}/${parsedResource.id}`,
          ),
        ),
      );
      const tracks = list.tracks.data.slice(0, 25).map((t) => ({
        title: t.title,
        artist: t.artist.name,
        length: t.duration ? t.duration * 1000 : undefined,
        isrc: t.isrc,
      }));
      if (!tracks.length)
        throw new Error("No recording metadata was available for this link.");
      return tracks;
    }
    if (parsedResource.provider === "apple") {
      const url = new URL("https://itunes.apple.com/lookup");
      url.search = new URLSearchParams({
        id: parsedResource.id,
        ...(parsedResource.kind === "album" ? { entity: "song" } : {}),
      }).toString();
      const parsed = itunesResponse.parse(await this.fetchJson(url));
      const tracks = parsed.results
        .filter(
          (r) =>
            (r.wrapperType === "track" || r.kind === "song") &&
            r.trackName &&
            r.artistName,
        )
        .slice(0, 25)
        .map((r) => ({
          title: r.trackName!,
          artist: r.artistName!,
          length: r.trackTimeMillis,
        }));
      if (!tracks.length)
        throw new Error("No recording metadata was available for this link.");
      return tracks;
    }
    if (parsedResource.provider === "spotify") {
      const url = new URL("https://open.spotify.com/oembed");
      url.search = new URLSearchParams({ url: key.resource }).toString();
      const info = spotifyOEmbed.parse(await this.fetchJson(url));
      return [{ title: info.title, artist: info.author_name ?? "" }];
    }
    throw new Error("No recording metadata was available for this link.");
  }
}

export function matchCredit(
  credit: Credit,
  tracks: Track[],
): Track | undefined {
  const normalize = (s: string) =>
    s
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  const cleanTitle = (s: string) =>
    normalize(
      s.replace(
        /\s*(?:\(|\[)\s*(?:official(?:\s+music)?\s*(?:audio|video)|audio|lyric(?:s)?\s*video)\s*(?:\)|\])/gi,
        " ",
      ),
    );
  const cleanArtist = (s: string) =>
    normalize(s.replace(/\s*(?:-\s*topic|vevo|official)$/i, ""));
  const titleNorm = normalize(credit.title);
  const artistNorm = cleanArtist(credit.artist);
  const primaryArtist =
    artistNorm.split(/[,&]|feat\.?|ft\.?/)[0]?.trim() ?? artistNorm;
  const creditIsrc = credit.isrc?.replace(/-/g, "").toUpperCase();
  const artistMatches = (trackArtist: string) => {
    if (!artistNorm) return true;
    const cand = cleanArtist(trackArtist);
    return (
      cand === artistNorm ||
      cand.includes(artistNorm) ||
      artistNorm.includes(cand) ||
      (primaryArtist.length >= 2 && cand.includes(primaryArtist))
    );
  };
  const durationOk = (durationMs: number) =>
    !credit.length || Math.abs(credit.length - durationMs) <= 8000;
  return (
    tracks.find(
      (t) =>
        creditIsrc &&
        t.isrc &&
        creditIsrc === t.isrc.replace(/-/g, "").toUpperCase(),
    ) ??
    tracks.find(
      (t) =>
        (normalize(t.title) === titleNorm ||
          cleanTitle(t.title) === titleNorm) &&
        artistMatches(t.artist) &&
        durationOk(t.durationMs),
    )
  );
}
