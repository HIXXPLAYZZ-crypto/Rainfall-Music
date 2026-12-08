import { randomUUID } from "node:crypto";
import {
  LoadType,
  Rest,
  type LavalinkResponse,
  type Track as BackendTrack,
} from "shoukaku";
import { checkedUrl, MediaStore } from "./media.js";
import { catalogKey, matchCredit, type MusicBrainz } from "./catalog.js";
import type { Track } from "./state.js";

export type SearchSource =
  "soundcloud" | "youtube" | "ytmusic" | "spotify" | "deezer";
type Route = { source: string; identifier: string };
const searchPrefixes: Record<SearchSource, string> = {
  soundcloud: "scsearch:",
  youtube: "ytsearch:",
  ytmusic: "ytmsearch:",
  spotify: "spsearch:",
  deezer: "dzsearch:",
};

const variantPenalties: readonly [RegExp, number][] = [
  [
    /\b(?:slowed|reverb|sped\s*up|speed\s*up|nightcore|8d|bass\s*boosted|lo-?fi|lofi)\b/i,
    45,
  ],
  [
    /\b(?:karaoke|instrumental|backing\s*track|ringtone|reaction|parody|chipmunk)\b/i,
    45,
  ],
  [/\b(?:cover|tribute|mashup|remix|flip|bootleg|metal\s*mix|reprise)\b/i, 35],
  [/\b(?:lyrics?|lyric\s*video|status)\b/i, 30],
  [/\b(?:live|concert|unplugged|acoustic)\b/i, 20],
  [/\bofficial\s*(?:music\s*)?video\b|\bmusic\s*video\b/i, 12],
  [/\bfrom\s*["“'(]/i, 25],
];

const officialArtistPattern =
  /(?:\s-\stopic$|vevo$|official|t-series|sony\s*music|zee\s*music|yrf|saregama|tips|universal|warner|atlantic|republic|monstercat|spinnin)/i;

function normSearchText(v: string) {
  return v
    .toLowerCase()
    .replace(/['’`".,!?|[\](){}:/\\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripParens(v: string) {
  return v
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function rankSearchTracks(query: string, tracks: Track[]): Track[] {
  if (tracks.length <= 1) return tracks;
  const normQuery = normSearchText(query);
  const queryWords = normQuery.split(" ").filter((w) => w.length > 1);
  const allowLong =
    /\b(?:live|mix|set|megamix|jukebox|hour|album|mashup|qawwali|podcast)\b/i.test(
      query,
    );
  return tracks
    .map((track, index) => {
      let score = Math.max(0, 6 - index) * 1.5;
      const title = track.title;
      const artist = track.artist;
      const fullNorm = normSearchText(`${title} ${artist}`);
      const baseTitle = normSearchText(stripParens(title));
      const fullTitle = normSearchText(title);

      if (fullTitle === normQuery) score += 30;
      else if (baseTitle === normQuery) score += 24;
      else if (fullNorm.includes(normQuery) && normQuery.length > 2)
        score += 14;

      if (queryWords.length) {
        let matched = 0;
        for (const w of queryWords) {
          if (fullNorm.includes(w)) matched++;
        }
        score += (matched / queryWords.length) * 20;
      }

      if (/\bofficial\s*audio\b/i.test(title) && !/\baudio\b/i.test(query))
        score += 12;
      if (
        track.url?.includes("music.youtube.com") ||
        track.source === "spotify"
      )
        score += 10;
      if (officialArtistPattern.test(artist)) score += 16;

      for (const [pattern, penalty] of variantPenalties) {
        if (!pattern.test(query) && pattern.test(title)) {
          score -= penalty;
        }
      }

      if (
        !allowLong &&
        !track.isStream &&
        (track.durationMs > 12 * 60_000 ||
          (track.durationMs > 0 && track.durationMs < 35_000))
      ) {
        score -= 25;
      }

      return { track, index, score };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((x) => x.track);
}

export function providerRoute(input: string): Route | undefined {
  const url = checkedUrl(input),
    host = url.hostname.toLowerCase(),
    p = url.pathname;
  if (
    [
      "www.youtube.com",
      "youtube.com",
      "music.youtube.com",
      "youtu.be",
    ].includes(host)
  ) {
    const video =
      host === "youtu.be"
        ? p.slice(1)
        : p === "/watch"
          ? url.searchParams.get("v")
          : p.match(/^\/(?:shorts|live)\/([a-zA-Z0-9_-]+)$/)?.[1];
    const list = url.searchParams.get("list");
    if (
      list &&
      /^[\w-]{10,100}$/.test(list) &&
      (p === "/playlist" || p === "/watch")
    )
      return {
        source: "youtube",
        identifier: "https://www.youtube.com/playlist?list=" + list,
      };
    if (video && /^[\w-]{11}$/.test(video))
      return {
        source: "youtube",
        identifier: "https://www.youtube.com/watch?v=" + video,
      };
    throw new Error("Provide a YouTube track or playlist link.");
  }
  if (
    ["soundcloud.com", "www.soundcloud.com", "m.soundcloud.com"].includes(host)
  ) {
    if (!/^\/[a-z0-9_-]{1,100}\/(sets\/)?[a-z0-9_-]{1,180}\/?$/i.test(p))
      throw new Error("Provide a public SoundCloud track or set.");
    return { source: "soundcloud", identifier: "https://soundcloud.com" + p };
  }
  if (
    /^([a-z0-9-]+)\.bandcamp\.com$/.test(host) &&
    /^\/(track|album)\/[a-z0-9-]+\/?$/.test(p)
  )
    return { source: "bandcamp", identifier: "https://" + host + p };
  if (
    ["www.twitch.tv", "twitch.tv"].includes(host) &&
    /^\/(?:[a-z0-9_]{1,25}|videos\/\d+)\/?$/i.test(p)
  )
    return { source: "twitch", identifier: "https://www.twitch.tv" + p };
  if (/(^|\.)(spotify\.com|apple\.com|deezer\.com)$/.test(host))
    throw new Error(
      "This catalog link needs an authorized metadata integration. Search for the artist and title instead.",
    );
  return undefined;
}

export class BoundedRest extends Rest {
  override async resolve(
    identifier: string,
  ): Promise<LavalinkResponse | undefined> {
    const url = new URL(this.url + "/loadtracks");
    url.searchParams.set("identifier", identifier);
    const res = await fetch(url, {
      headers: { Authorization: this.auth },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    const limit = 4 * 1024 * 1024;
    if (!res.ok || Number(res.headers.get("content-length") ?? 0) > limit) {
      await res.body?.cancel();
      throw new Error("The source request was rejected.");
    }
    const reader = res.body?.getReader();
    if (!reader) return;
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new Error("The playlist response is too large.");
      }
      chunks.push(part.value);
    }
    return JSON.parse(
      Buffer.concat(chunks).toString("utf8"),
    ) as LavalinkResponse;
  }
}
function publicHttps(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  try {
    return checkedUrl(value).href;
  } catch {
    return;
  }
}
function clean(value: unknown, max: number): string {
  return typeof value === "string"
    ? value
        .replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .trim()
        .slice(0, max)
    : "";
}
function normalize(t: BackendTrack, requester: string, source: string): Track {
  const info = t.info;
  if (
    !info ||
    !t.encoded ||
    typeof t.encoded !== "string" ||
    t.encoded.length > 65536 ||
    !Number.isSafeInteger(info.length) ||
    info.length < 0
  )
    throw new Error("Invalid track returned by source.");
  const extra =
    t.pluginInfo && typeof t.pluginInfo === "object"
      ? (t.pluginInfo as Record<string, unknown>)
      : {};
  const track: Track = {
    id: randomUUID(),
    encoded: t.encoded,
    title: clean(info.title, 200) || "Audio file",
    artist: clean(info.author, 160) || "Unknown artist",
    durationMs: info.length,
    requestedBy: requester,
    source: source === "local" ? "attachment" : clean(info.sourceName, 32),
    isStream: info.isStream === true,
    seekable: info.isSeekable === true,
  };
  const artwork = publicHttps(info.artworkUrl);
  const url = source === "local" ? undefined : publicHttps(info.uri);
  if (url) track.url = url;
  if (artwork) track.artwork = artwork;
  if (info.isrc) track.isrc = clean(info.isrc, 32);
  if (extra.albumName) track.album = clean(extra.albumName, 160);
  if (extra.genre) track.genre = clean(extra.genre, 64);
  if (typeof extra.isExplicit === "boolean") track.explicit = extra.isExplicit;
  return track;
}
export interface ResolverNode {
  name: string;
  available: string[];
  resolve(input: string): Promise<LavalinkResponse | undefined>;
}
export class Resolver {
  private readonly cache = new Map<
    string,
    { tracks: Track[]; until: number }
  >();
  private readonly pending = new Map<string, Promise<Track[]>>();
  constructor(
    private readonly select: () => ResolverNode[],
    private readonly sources: SearchSource[],
    private readonly media?: MediaStore,
    private readonly catalog?: MusicBrainz,
    private readonly onCache?: (hit: boolean) => void,
  ) {}
  async search(
    raw: string,
    requester: string,
    sources?: string[],
  ): Promise<Track[]> {
    const input = raw.trim();
    const order = (sources ?? this.sources).filter((s): s is SearchSource =>
      this.sources.includes(s as SearchSource),
    );
    const normalizedInput =
      /^[a-z][a-z\d+.-]*:/i.test(input) || input.startsWith("//")
        ? input
        : input.toLowerCase();
    const key = JSON.stringify([order, normalizedInput]);
    if (!input || input.length > 4096 || /[\p{Cc}]/u.test(input)) {
      throw new Error("Enter a song name or a public HTTPS URL.");
    }
    const cached = this.cache.get(key);
    if (cached && cached.until > Date.now()) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      this.onCache?.(true);
      return cached.tracks.map((t) => ({
        ...t,
        id: randomUUID(),
        requestedBy: requester,
      }));
    }
    this.onCache?.(false);
    let pending = this.pending.get(key);
    if (!pending) {
      if (this.pending.size >= 12)
        throw new Error("Music search is busy. Try again shortly.");
      pending = this.load(input, order).finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    const tracks = await pending;
    if (
      tracks.length &&
      tracks.length <= 25 &&
      !input.includes("?") &&
      tracks[0]!.source !== "attachment"
    ) {
      this.cache.set(key, { tracks, until: Date.now() + 600_000 });
      if (this.cache.size > 128)
        this.cache.delete(this.cache.keys().next().value!);
    }
    return tracks.map((t) => ({
      ...t,
      id: randomUUID(),
      requestedBy: requester,
    }));
  }
  private async load(
    input: string,
    order: SearchSource[],
    withinManifest = false,
  ): Promise<Track[]> {
    const nodes = this.select();
    if (!nodes.length) throw new Error("No audio node is ready.");
    const key = catalogKey(input);
    if (key && "resource" in key) {
      const url = new URL(key.resource);
      const isSpotify = url.hostname === "open.spotify.com";
      const provider = isSpotify
        ? "spotify"
        : url.hostname === "www.deezer.com"
          ? "deezer"
          : "applemusic";
      const kind = /^\/(?:[a-z]{2}\/)?(album|playlist)\//.exec(
        url.pathname,
      )?.[1];
      if (nodes.some((n) => n.available.includes(provider))) {
        try {
          const direct = await this.resolveRoutes(
            [{ source: provider, identifier: key.resource }],
            nodes,
          );
          if (direct.length) return direct;
        } catch {
          // Fall through to catalog API fallback or explicit restriction error below.
        }
      }
      if (isSpotify && kind) {
        throw new Error(
          "This Spotify album or playlist is restricted by Spotify's API policy (check SPOTIFY_CLIENT_ID / Extended Quota Mode, or use a track URL or search query).",
        );
      }
    }
    const credits =
      key && this.catalog ? await this.catalog.lookupMany(key) : undefined;
    if (key && !credits)
      throw new Error(
        "MusicBrainz catalog metadata is disabled on this deployment.",
      );
    if (credits && credits.length > 1) {
      const batch = credits.slice(0, 25);
      const out = new Array<Track | undefined>(batch.length);
      let nextIdx = 0;
      const workerCount = Math.min(4, batch.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (nextIdx < batch.length) {
            const idx = nextIdx++;
            const credit = batch[idx]!;
            const tracks = await this.searchTerm(
              [credit.artist, credit.title].filter(Boolean).join(" "),
              order,
              nodes,
            );
            out[idx] = matchCredit(credit, tracks) ?? tracks[0];
          }
        }),
      );
      return out.filter((t): t is Track => Boolean(t));
    }
    const credit = credits?.[0];
    if (credit) input = [credit.artist, credit.title].filter(Boolean).join(" ");
    const routes: Route[] = [];
    if (/^[a-z][a-z\d+.-]*:/i.test(input) || input.startsWith("//")) {
      const route = providerRoute(input);
      if (route) routes.push(route);
      else {
        if (!this.media || !nodes.some((n) => n.available.includes("local"))) {
          throw new Error("Direct media is disabled on this deployment.");
        }
        if (/\.(m3u8?|pls)$/i.test(checkedUrl(input).pathname)) {
          if (withinManifest)
            throw new Error("Nested playlists are unsupported.");
          const result: Track[] = [];
          for (const entry of await this.media.manifest(input)) {
            const [first] = await this.load(entry, order, true);
            if (!first) throw new Error("A playlist item is unavailable.");
            result.push(first);
          }
          return result;
        }
        routes.push({
          source: "local",
          identifier: await this.media.acquire(input),
        });
      }
    } else {
      if (input.length > 250 || input.startsWith("/") || input.includes("\\")) {
        throw new Error("Enter a song or artist name, or an HTTPS URL.");
      }
      for (const s of order)
        routes.push({
          source: s === "ytmusic" ? "youtube" : s,
          identifier: searchPrefixes[s] + input,
        });
    }
    return this.resolveRoutes(
      routes,
      nodes,
      credit,
      credit ? undefined : input,
    );
  }
  private async searchTerm(
    term: string,
    order: SearchSource[],
    nodes: ResolverNode[],
  ): Promise<Track[]> {
    const routes = order.map((s) => ({
      source: s === "ytmusic" ? "youtube" : s,
      identifier: searchPrefixes[s] + term,
    }));
    try {
      return await this.resolveRoutes(routes, nodes, undefined, term);
    } catch {
      return [];
    }
  }
  private async resolveRoutes(
    routes: Route[],
    nodes: ResolverNode[],
    credit?: { title: string; artist: string; length?: number; isrc?: string },
    searchQuery?: string,
  ): Promise<Track[]> {
    let attempted = false;
    let failures = 0;
    for (const route of routes) {
      for (const node of nodes
        .filter((n) => n.available.includes(route.source))
        .slice(0, 2)) {
        attempted = true;
        let response: LavalinkResponse | undefined;
        try {
          response = await node.resolve(route.identifier);
        } catch {
          failures++;
          continue;
        }
        if (response?.loadType === LoadType.ERROR) {
          failures++;
          continue;
        }
        if (!response || response.loadType === LoadType.EMPTY) break;
        const found =
          response.loadType === LoadType.TRACK
            ? [response.data]
            : response.loadType === LoadType.SEARCH
              ? response.data.slice(0, 25)
              : response.loadType === LoadType.PLAYLIST
                ? response.data.tracks
                : [];
        if (found.length > 500)
          throw new Error("This playlist exceeds the 500-track import limit.");
        if (found.length) {
          const tracks = found.map((t) => normalize(t, "", route.source));
          if (credit) {
            const match = matchCredit(credit, tracks);
            if (match) return [match];
            continue;
          }
          if (response.loadType === LoadType.SEARCH && searchQuery) {
            return rankSearchTracks(searchQuery, tracks);
          }
          return tracks;
        }
      }
    }
    if (!attempted)
      throw new Error("This music source is disabled on all available nodes.");
    if (failures)
      throw new Error("The music source is temporarily unavailable.");
    return [];
  }
}
