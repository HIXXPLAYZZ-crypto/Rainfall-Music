import { createHash, randomUUID } from "node:crypto";
import {
  LoadType,
  Rest,
  type LavalinkResponse,
  type Track as BackendTrack,
} from "shoukaku";
import { checkedUrl, MediaStore } from "./media.js";
import {
  catalogKey,
  matchCredit,
  type Credit,
  type MusicBrainz,
} from "./catalog.js";
import {
  SpotifyApiError,
  isShortSpotifyUrl,
  parseSpotifyTarget,
  type SpotifyClient,
} from "./spotify.js";
import {
  isSoundCloudUrl,
  type SoundCloudClient,
  type SoundCloudTrack,
} from "./soundcloud.js";
import type { Track } from "./state.js";

export interface ImportProgress {
  total: number;
  loaded: number;
  skipped: number;
  active: boolean;
}
export interface ProgressiveSearchResult {
  initial: Track[];
  totalExpected?: number;
  continueLoading?: (opts: {
    maxQueue?: number;
    signal?: AbortSignal;
    onBatch: (tracks: Track[], progress: ImportProgress) => Promise<void>;
    onProgress?: (progress: ImportProgress) => void;
  }) => Promise<void>;
}

export type SearchSource =
  "soundcloud" | "youtube" | "ytmusic" | "spotify" | "deezer" | "jiosaavn";
type Route = { source: string; identifier: string };
const searchPrefixes: Record<SearchSource, string> = {
  soundcloud: "scsearch:",
  youtube: "ytsearch:",
  ytmusic: "ytmsearch:",
  spotify: "spsearch:",
  deezer: "dzsearch:",
  jiosaavn: "jssearch:",
};

const variantPenalties: readonly [RegExp, number][] = [
  [
    /\b(?:slowed|reverb|sped\s*up|speed\s*up|nightcore|8d|3d\s*audio|bass\s*boost(?:ed)?|lo-?fi|lofi)\b/i,
    55,
  ],
  [
    /\b(?:karaoke|instrumental|backing\s*track|ringtone|reaction|parody|chipmunk|ai\s*(?:cover|version|mix|song|music|generated))\b/i,
    55,
  ],
  [
    /\b(?:cover|tribute|mashup|mash\s*up|medley|remix|rmx|flip|bootleg|remake|edit|vip|reprise|hardstyle|phonk|drill|trap\s*mix|edm|dubstep|club\s*mix|metal\s*mix|dj\s+[a-z0-9]+)\b/i,
    45,
  ],
  [/\b(?:lyrics?|lyric\s*video|status)\b/i, 35],
  [/\b(?:live|concert|unplugged|acoustic)\b/i, 20],
  [/\bofficial\s*(?:music\s*)?video\b|\bmusic\s*video\b/i, 12],
  [/\bfrom\s*["“'(]/i, 25],
];

const officialArtistPattern =
  /(?:\s-\stopic$|vevo$|official|t-series|sony\s*music|zee\s*music|yrf|saregama|tips|universal|warner|atlantic|republic|monstercat|spinnin)/i;

const searchStopWords = new Set([
  "by",
  "ft",
  "feat",
  "featuring",
  "vs",
  "the",
  "and",
  "of",
  "in",
  "on",
  "to",
  "a",
  "an",
  "for",
  "with",
  "from",
  "full",
  "original",
  "version",
  "official",
  "audio",
  "song",
  "music",
  "video",
  "hd",
  "hq",
  "mp3",
]);

export interface RankOptions {
  targetDurationMs?: number;
  artist?: string;
  title?: string;
  popularityByUrl?: ReadonlyMap<string, { plays: number; verified: boolean }>;
}

function variantText(v: string) {
  return v
    .normalize("NFKC")
    .replace(/[_|./\\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function consonantKey(word: string) {
  return word.length >= 4 ? word.replace(/[aeiou]/g, "") : "";
}

function tokenMatches(needle: string, haystackWords: string[]): boolean {
  if (haystackWords.includes(needle)) return true;
  if (needle.length >= 4) {
    const skel = consonantKey(needle);
    const prefix = needle.slice(0, 4);
    for (const candidate of haystackWords) {
      if (candidate.includes(needle) || needle.includes(candidate)) {
        if (Math.min(candidate.length, needle.length) >= 3) return true;
      }
      if (skel.length >= 3 && consonantKey(candidate) === skel) return true;
      if (candidate.length >= 4 && candidate.startsWith(prefix)) return true;
    }
  }
  return false;
}

function normSearchText(v: string) {
  return v
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’`".,!?|[\](){}:/\\_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripParens(v: string) {
  return v
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function rankSearchTracks(
  query: string,
  tracks: Track[],
  opts?: RankOptions,
): Track[] {
  if (tracks.length <= 1) return tracks;
  const normQuery = normSearchText(query);
  const queryVariant = variantText(query);
  const queryWords = normQuery.split(" ").filter((w) => w.length > 1);
  const significantQueryWords = queryWords.filter(
    (w) => !searchStopWords.has(w),
  );
  const artistWords = opts?.artist
    ? normSearchText(opts.artist)
        .split(" ")
        .filter((w) => w.length > 1 && !searchStopWords.has(w))
    : (() => {
        const qBy = /\bby\s+([a-z0-9 ]{2,50})$/i.exec(queryVariant);
        return qBy?.[1]
          ? normSearchText(qBy[1])
              .split(" ")
              .filter((w) => w.length > 1 && !searchStopWords.has(w))
          : [];
      })();
  const allExpectedWords = [
    ...new Set([...significantQueryWords, ...artistWords]),
  ];
  const allowLong =
    Boolean(opts?.targetDurationMs && opts.targetDurationMs > 12 * 60_000) ||
    /\b(?:live|mix|set|megamix|jukebox|hour|album|mashup|qawwali|podcast)\b/i.test(
      queryVariant,
    );
  const queryHasX = /(?:^|\s)x(?:\s|$)/i.test(queryVariant);
  return tracks
    .map((track, index) => {
      let score = Math.max(0, 8 - index) * 1.25;
      const title = track.title;
      const artist = track.artist;
      const candVariant = variantText(title);
      const fullNorm = normSearchText(`${title} ${artist}`);
      const fullWords = fullNorm.split(" ").filter((w) => w.length > 1);
      const baseTitle = normSearchText(stripParens(title));
      const baseTitleWords = baseTitle
        .split(" ")
        .filter((w) => w.length >= 3 && !searchStopWords.has(w));
      const normCandArtist = normSearchText(artist);
      const candArtistWords = normCandArtist
        .split(" ")
        .filter((w) => w.length > 1);
      const fullTitle = normSearchText(title);

      if (normQuery) {
        if (fullTitle === normQuery) score += 30;
        else if (baseTitle === normQuery) score += 24;
        else if (fullNorm.includes(normQuery) && normQuery.length > 2)
          score += 14;
      }

      if (significantQueryWords.length) {
        let matched = 0;
        for (const w of significantQueryWords) {
          if (tokenMatches(w, fullWords)) matched++;
        }
        score += (matched / significantQueryWords.length) * 22;
      }

      if (artistWords.length) {
        const artistMatched = artistWords.filter((w) =>
          tokenMatches(w, candArtistWords),
        ).length;
        if (artistMatched === artistWords.length) score += 34;
        else if (artistMatched > 0)
          score += (artistMatched / artistWords.length) * 14;
        else if (!officialArtistPattern.test(artist)) score -= 12;
      }

      if (
        track.url?.includes("music.youtube.com") ||
        track.source === "spotify"
      ) {
        score += 10;
      }
      if (officialArtistPattern.test(artist)) score += 16;

      let penaltyCount = 0;
      for (const [pattern, penalty] of variantPenalties) {
        if (!pattern.test(queryVariant) && pattern.test(candVariant)) {
          score -= penalty;
          penaltyCount++;
        }
      }
      if (!queryHasX && /(?:^|\s)x(?:\s|$)/i.test(candVariant)) {
        score -= 45;
        penaltyCount++;
      }
      if (
        !/\.(?:mp3|wav|flac)\b/i.test(query) &&
        /\.(?:mp3|wav|flac)\b/i.test(title)
      ) {
        score -= 15;
      }
      if (
        (title.match(/\s+[-|—]\s+|_+/g)?.length ?? 0) >= 3 &&
        !/\b(?:mashup|medley|mix|feat|ft)\b/i.test(queryVariant)
      ) {
        score -= 28;
        penaltyCount++;
      }
      const byMatch = /\bby\s+([a-z0-9 ]{2,40})/i.exec(candVariant);
      if (byMatch?.[1] && allExpectedWords.length) {
        const byWords = normSearchText(byMatch[1])
          .split(" ")
          .filter((w) => w.length >= 3 && !searchStopWords.has(w))
          .slice(0, 3);
        const queryBy = /\bby\s+([a-z0-9 ]{2,40})/i.exec(queryVariant);
        const queryByLead = queryBy?.[1]
          ? normSearchText(queryBy[1])
              .split(" ")
              .find((w) => w.length >= 3 && !searchStopWords.has(w))
          : undefined;
        const leadUnknown =
          byWords[0] &&
          (!tokenMatches(byWords[0], allExpectedWords) ||
            (queryByLead && !tokenMatches(byWords[0], [queryByLead])));
        if (
          byWords.length &&
          (leadUnknown ||
            byWords.every((w) => !tokenMatches(w, allExpectedWords)))
        ) {
          score -= 42;
          penaltyCount++;
        }
      }

      let extraWords = 0;
      if (allExpectedWords.length) {
        for (const w of baseTitleWords) {
          if (!tokenMatches(w, allExpectedWords)) extraWords++;
        }
        if (extraWords > 1) {
          score -= Math.min(28, (extraWords - 1) * 7);
        }
      }

      if (
        /\bofficial\s*audio\b/i.test(title) &&
        !/\baudio\b/i.test(query) &&
        penaltyCount === 0 &&
        extraWords <= 1
      ) {
        score += 12;
      }

      const targetMs = opts?.targetDurationMs;
      if (targetMs && targetMs > 0 && !track.isStream && track.durationMs > 0) {
        const diff = Math.abs(targetMs - track.durationMs);
        const ratio =
          Math.max(targetMs, track.durationMs) /
          Math.min(targetMs, track.durationMs);
        if (diff <= 15_000) score += 32;
        else if (diff <= 35_000) score += 20;
        else if (diff <= 60_000) score += 4;
        else if (diff <= 120_000 && ratio < 1.5) score -= 15;
        else score -= 55;
      } else if (
        !allowLong &&
        !track.isStream &&
        (track.durationMs > 20 * 60_000 ||
          (track.durationMs > 0 && track.durationMs < 35_000))
      ) {
        score -= 25;
      }

      const pop = track.url ? opts?.popularityByUrl?.get(track.url) : undefined;
      if (pop && penaltyCount === 0) {
        if (pop.plays > 0)
          score += Math.min(10, Math.log10(pop.plays + 1) * 1.5);
        if (pop.verified) score += 6;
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
  if (info.isrc)
    track.isrc = clean(info.isrc, 32).replace(/-/g, "").toUpperCase();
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
  private readonly lavalinkScFailed = new Map<string, number>();
  constructor(
    private readonly select: () => ResolverNode[],
    private readonly sources: SearchSource[],
    private readonly media?: MediaStore,
    private readonly catalog?: MusicBrainz,
    private readonly onCache?: (hit: boolean) => void,
    private readonly spotify?: SpotifyClient,
    private readonly soundcloud?: SoundCloudClient,
  ) {}
  private stamp(tracks: Track[], requester: string): Track[] {
    return tracks.map((t) => ({
      ...t,
      id: randomUUID(),
      requestedBy: requester,
    }));
  }

  async searchProgressive(
    raw: string,
    requester: string,
    opts?: {
      sources?: string[];
      maxPlaylist?: number;
      signal?: AbortSignal;
      spotifyUserToken?: string;
    },
  ): Promise<ProgressiveSearchResult> {
    const input = raw.trim();
    if (!input || input.length > 4096 || /[\p{Cc}]/u.test(input)) {
      throw new Error("Enter a song name or a public HTTPS URL.");
    }
    const order = (opts?.sources ?? this.sources).filter(
      (s): s is SearchSource => this.sources.includes(s as SearchSource),
    );
    const maxPlaylist = Math.max(1, Math.min(500, opts?.maxPlaylist ?? 250));
    const prep = await this.prepareInput(
      input,
      order,
      maxPlaylist,
      opts?.signal,
      false,
      opts?.spotifyUserToken,
    );
    if ("tracks" in prep) {
      return { initial: this.stamp(prep.tracks, requester) };
    }
    if ("manifest" in prep) {
      const entries = prep.manifest
        .slice(0, maxPlaylist)
        .map((query) => ({ query }));
      return this.progressiveEntries(entries, order, requester, true, opts);
    }

    const credits = prep.credits;
    if (credits.length <= 1) {
      const credit = credits[0];
      if (!credit) return { initial: [] };
      const single = await this.resolveCreditTrack(credit, order, prep.nodes);
      return { initial: this.stamp(single ? [single] : [], requester) };
    }
    return this.progressiveEntries(
      credits.map((credit) => ({ credit })),
      order,
      requester,
      false,
      opts,
      prep.nodes,
    );
  }

  async resolveImport(
    items: Array<{ query?: string; credit?: Credit }>,
    requester: string,
    opts?: {
      sources?: string[];
      maxPlaylist?: number;
      signal?: AbortSignal;
    },
  ): Promise<ProgressiveSearchResult> {
    const order = (opts?.sources ?? this.sources).filter(
      (s): s is SearchSource => this.sources.includes(s as SearchSource),
    );
    const maxPlaylist = Math.max(1, Math.min(500, opts?.maxPlaylist ?? 250));
    return this.progressiveEntries(
      items.slice(0, maxPlaylist),
      order,
      requester,
      false,
      opts,
    );
  }

  private async resolveProgressiveItem(
    item: { query?: string; credit?: Credit },
    order: SearchSource[],
    withinManifest: boolean,
    nodes?: ResolverNode[],
  ): Promise<Track[]> {
    if (item.credit) {
      const resolved = await this.resolveCreditTrack(
        item.credit,
        order,
        nodes ?? this.select(),
      );
      return resolved ? [resolved] : [];
    }
    if (item.query) {
      try {
        const tracks = await this.load(item.query, order, withinManifest);
        if (withinManifest) return tracks.slice(0, 1);
        return URL.canParse(item.query) || /^spotify:/i.test(item.query)
          ? tracks
          : tracks.slice(0, 1);
      } catch {
        return [];
      }
    }
    return [];
  }

  private async progressiveEntries(
    entries: Array<{ query?: string; credit?: Credit }>,
    order: SearchSource[],
    requester: string,
    withinManifest: boolean,
    opts?: { signal?: AbortSignal },
    initialNodes?: ResolverNode[],
  ): Promise<ProgressiveSearchResult> {
    if (!entries.length) return { initial: [] };
    if (entries.length === 1) {
      const tracks = await this.resolveProgressiveItem(
        entries[0]!,
        order,
        withinManifest,
        initialNodes,
      );
      if (!tracks.length) {
        throw new Error(
          withinManifest
            ? "A playlist item is unavailable."
            : "No playable tracks could be matched from this collection.",
        );
      }
      return { initial: this.stamp(tracks, requester) };
    }

    let firstIdx = -1;
    let firstTracks: Track[] = [];
    for (let i = 0; i < entries.length; i++) {
      if (opts?.signal?.aborted) break;
      const found = await this.resolveProgressiveItem(
        entries[i]!,
        order,
        withinManifest,
        initialNodes,
      );
      if (found.length) {
        firstIdx = i;
        firstTracks = found;
        break;
      }
    }
    if (!firstTracks.length) {
      throw new Error(
        withinManifest
          ? "A playlist item is unavailable."
          : "No playable tracks could be matched from this collection.",
      );
    }

    const total = entries.length;
    const startFrom = firstIdx + 1;
    return {
      initial: this.stamp(firstTracks, requester),
      totalExpected: total,
      continueLoading:
        startFrom >= total
          ? undefined
          : async (hooks) => {
              let loaded = firstTracks.length;
              let skipped = firstIdx;
              const cap = Math.min(
                total + firstTracks.length,
                hooks.maxQueue ?? total * 5,
              );
              const chunkSize = 6;
              for (
                let offset = startFrom;
                offset < total && loaded < cap;
                offset += chunkSize
              ) {
                if (hooks.signal?.aborted || opts?.signal?.aborted) break;
                const slice = entries.slice(
                  offset,
                  Math.min(total, offset + chunkSize),
                );
                const results = new Array<Track[]>(slice.length);
                let cursor = 0;
                const workerCount = Math.min(4, slice.length);
                await Promise.all(
                  Array.from({ length: workerCount }, async () => {
                    while (cursor < slice.length) {
                      if (hooks.signal?.aborted || opts?.signal?.aborted)
                        return;
                      const idx = cursor++;
                      results[idx] = await this.resolveProgressiveItem(
                        slice[idx]!,
                        order,
                        withinManifest,
                      );
                    }
                  }),
                );
                if (hooks.signal?.aborted || opts?.signal?.aborted) break;
                const resolvedBatch: Track[] = [];
                for (const itemTracks of results) {
                  if (itemTracks?.length) {
                    for (const t of itemTracks) {
                      if (loaded >= cap) break;
                      resolvedBatch.push(t);
                      loaded++;
                    }
                  } else {
                    skipped++;
                  }
                }
                if (resolvedBatch.length) {
                  await hooks.onBatch(this.stamp(resolvedBatch, requester), {
                    total,
                    loaded,
                    skipped,
                    active: true,
                  });
                } else {
                  hooks.onProgress?.({ total, loaded, skipped, active: true });
                }
              }
              hooks.onProgress?.({ total, loaded, skipped, active: false });
            },
    };
  }

  async search(
    raw: string,
    requester: string,
    sources?: string[],
    spotifyUserToken?: string,
    metadataOnly = false,
  ): Promise<Track[]> {
    const input = raw.trim();
    const order = (sources ?? this.sources).filter((s): s is SearchSource =>
      this.sources.includes(s as SearchSource),
    );
    const normalizedInput =
      /^[a-z][a-z\d+.-]*:/i.test(input) || input.startsWith("//")
        ? input
        : input.toLowerCase();
    const tokenScope = spotifyUserToken
      ? createHash("sha256").update(spotifyUserToken).digest("hex").slice(0, 12)
      : "";
    const spTarget = parseSpotifyTarget(normalizedInput);
    const bypassCache =
      metadataOnly ||
      Boolean(spotifyUserToken) ||
      spTarget?.kind === "playlist" ||
      isShortSpotifyUrl(normalizedInput);
    const key = JSON.stringify([order, normalizedInput, tokenScope]);
    if (!input || input.length > 4096 || /[\p{Cc}]/u.test(input)) {
      throw new Error("Enter a song name or a public HTTPS URL.");
    }
    const cached = bypassCache ? undefined : this.cache.get(key);
    if (cached && cached.until > Date.now()) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      this.onCache?.(true);
      return this.stamp(cached.tracks, requester);
    }
    this.onCache?.(false);
    let pending = metadataOnly ? undefined : this.pending.get(key);
    if (!pending) {
      if (this.pending.size >= 12)
        throw new Error("Music search is busy. Try again shortly.");
      const job = this.load(
        input,
        order,
        false,
        spotifyUserToken,
        metadataOnly,
      );
      if (metadataOnly) {
        return this.stamp(await job, requester);
      }
      pending = job.finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    const tracks = await pending;
    if (
      !bypassCache &&
      tracks.length &&
      tracks.length <= 25 &&
      !input.includes("?") &&
      tracks[0]!.source !== "attachment"
    ) {
      this.cache.set(key, { tracks, until: Date.now() + 600_000 });
      if (this.cache.size > 128)
        this.cache.delete(this.cache.keys().next().value!);
    }
    return this.stamp(tracks, requester);
  }

  private dedupeCredits(credits: Credit[]): Credit[] {
    const seen = new Set<string>();
    const out: Credit[] = [];
    for (const c of credits) {
      const k = c.isrc
        ? "isrc:" + c.isrc.toUpperCase()
        : (c.artist + "\0" + c.title).toLowerCase().trim();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(c);
    }
    return out;
  }

  private async prepareInput(
    rawInput: string,
    order: SearchSource[],
    maxPlaylist = 250,
    signal?: AbortSignal,
    withinManifest = false,
    spotifyUserToken?: string,
    metadataOnly = false,
  ): Promise<
    | { tracks: Track[] }
    | { manifest: string[] }
    | { credits: Credit[]; nodes: ResolverNode[] }
  > {
    const nodes = this.select();
    if (!nodes.length) throw new Error("No audio node is ready.");

    let input = rawInput;
    if (isShortSpotifyUrl(input)) {
      if (!this.spotify) {
        throw new Error("Shortened Spotify links require Spotify integration.");
      }
      const expanded = await this.spotify.expandShortUrl(input);
      if (!expanded) {
        throw new Error("Unable to resolve shortened Spotify link.");
      }
      input = expanded.canonicalUrl;
    }

    const spTarget = parseSpotifyTarget(input);
    if (spTarget) {
      if (
        spTarget.kind === "track" &&
        nodes.some((n) => n.available.includes("spotify"))
      ) {
        try {
          const direct = await this.resolveRoutes(
            [{ source: "spotify", identifier: spTarget.canonicalUrl }],
            nodes,
          );
          if (direct.length) return { tracks: direct };
        } catch {
          // Fall through to native Spotify API or catalog metadata.
        }
      }
      if (this.spotify?.configured) {
        try {
          const credits = await this.spotify.resolve(
            spTarget,
            maxPlaylist,
            spotifyUserToken,
            signal,
          );
          return { credits: this.dedupeCredits(credits), nodes };
        } catch (err) {
          if (err instanceof SpotifyApiError) {
            throw err;
          }
          throw err;
        }
      }
    }

    const key = catalogKey(input);
    if (key && "resource" in key) {
      const url = new URL(key.resource);
      const isSpotify = url.hostname === "open.spotify.com";
      const provider = isSpotify
        ? "spotify"
        : url.hostname === "www.deezer.com"
          ? "deezer"
          : "applemusic";
      const kind = /^\/(?:[a-z]{2}\/)?(album|playlist|artist)\//.exec(
        url.pathname,
      )?.[1];
      if (nodes.some((n) => n.available.includes(provider))) {
        try {
          const direct = await this.resolveRoutes(
            [{ source: provider, identifier: key.resource }],
            nodes,
          );
          if (direct.length) return { tracks: direct };
        } catch {
          // Fall through to catalog API fallback or explicit restriction error below.
        }
      }
      if (isSpotify && kind) {
        throw new Error(
          "This Spotify " +
            kind +
            " is restricted by Spotify's API policy (check SPOTIFY_CLIENT_ID / Extended Quota Mode, or use a track URL or search query).",
        );
      }
    }

    const credits =
      key && this.catalog ? await this.catalog.lookupMany(key) : undefined;
    if (key && !credits) {
      throw new Error(
        "MusicBrainz catalog metadata is disabled on this deployment.",
      );
    }
    if (credits?.length) {
      return { credits: this.dedupeCredits(credits), nodes };
    }

    if (
      !withinManifest &&
      isSoundCloudUrl(input) &&
      this.soundcloud &&
      this.media &&
      nodes.some((n) => n.available.includes("local"))
    ) {
      const anyHealthyScNode = nodes.some(
        (n) =>
          n.available.includes("soundcloud") &&
          (this.lavalinkScFailed.get(n.name) ?? 0) <= Date.now(),
      );
      if (!anyHealthyScNode || /\/sets\//i.test(input)) {
        const scTracks = await this.soundcloud
          .resolveUrl(input, maxPlaylist, signal)
          .catch(() => []);
        if (scTracks.length > 1) {
          return {
            manifest: scTracks.map((t) => t.permalinkUrl),
          };
        }
      }
    }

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
          return { manifest: await this.media.manifest(input) };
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
    return {
      tracks: await this.resolveRoutes(
        routes,
        nodes,
        undefined,
        input,
        metadataOnly,
      ),
    };
  }

  private async resolveCreditTrack(
    credit: Credit,
    order: SearchSource[],
    nodes: ResolverNode[],
  ): Promise<Track | undefined> {
    const term = [credit.artist, credit.title].filter(Boolean).join(" ");
    let tracks = await this.searchTerm(term, order, nodes, credit);
    if (!tracks.length) tracks = await this.searchTerm(term, order, nodes);
    const chosen =
      matchCredit(credit, tracks) ??
      rankSearchTracks(term, tracks, {
        targetDurationMs: credit.length,
        artist: credit.artist,
        title: credit.title,
      })[0];
    if (!chosen) return undefined;
    return {
      ...chosen,
      ...(credit.album && !chosen.album ? { album: credit.album } : {}),
      ...(typeof credit.explicit === "boolean" && chosen.explicit === undefined
        ? { explicit: credit.explicit }
        : {}),
    };
  }

  private async load(
    input: string,
    order: SearchSource[],
    withinManifest = false,
    spotifyUserToken?: string,
    metadataOnly = false,
  ): Promise<Track[]> {
    const prep = await this.prepareInput(
      input,
      order,
      250,
      undefined,
      withinManifest,
      spotifyUserToken,
      metadataOnly,
    );
    if ("tracks" in prep) return prep.tracks;
    if ("manifest" in prep) {
      const result: Track[] = [];
      for (const entry of prep.manifest) {
        const [first] = await this.load(entry, order, true);
        if (!first) throw new Error("A playlist item is unavailable.");
        result.push(first);
      }
      return result;
    }
    const credits = prep.credits;
    if (credits.length > 1) {
      const batch = credits.slice(0, 25);
      const out = new Array<Track | undefined>(batch.length);
      let nextIdx = 0;
      const workerCount = Math.min(4, batch.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (nextIdx < batch.length) {
            const idx = nextIdx++;
            out[idx] = await this.resolveCreditTrack(
              batch[idx]!,
              order,
              prep.nodes,
            );
          }
        }),
      );
      return out.filter((t): t is Track => Boolean(t));
    }
    const credit = credits[0];
    if (!credit) return [];
    const term = [credit.artist, credit.title].filter(Boolean).join(" ");
    const routes: Route[] = [];
    for (const s of order)
      routes.push({
        source: s === "ytmusic" ? "youtube" : s,
        identifier: searchPrefixes[s] + term,
      });
    return this.resolveRoutes(routes, prep.nodes, credit);
  }
  private async searchTerm(
    term: string,
    order: SearchSource[],
    nodes: ResolverNode[],
    credit?: Credit,
  ): Promise<Track[]> {
    const routes = order.map((s) => ({
      source: s === "ytmusic" ? "youtube" : s,
      identifier: searchPrefixes[s] + term,
    }));
    try {
      return await this.resolveRoutes(routes, nodes, credit, term);
    } catch {
      return [];
    }
  }
  private toCandidateTrack(sc: SoundCloudTrack): Track {
    return {
      id: randomUUID(),
      encoded: "",
      title: clean(sc.title, 200) || "SoundCloud track",
      artist: clean(sc.artist, 160) || "SoundCloud",
      durationMs: sc.durationMs,
      requestedBy: "",
      source: "soundcloud",
      isStream: false,
      seekable: true,
      url: sc.permalinkUrl,
      ...(sc.artwork ? { artwork: sc.artwork } : {}),
    };
  }

  private async resolveSoundCloudDirect(
    identifier: string,
    nodes: ResolverNode[],
    credit?: Credit,
    searchQuery?: string,
    metadataOnly = false,
  ): Promise<Track[]> {
    if (!this.soundcloud || !this.media) return [];
    const localNodes = nodes.filter((n) => n.available.includes("local"));
    if (!localNodes.length && !metadataOnly) return [];

    const scTracks = identifier.startsWith("scsearch:")
      ? await this.soundcloud.search(
          identifier.slice(9),
          metadataOnly ? 15 : 15,
        )
      : await this.soundcloud.resolveUrl(identifier, 50);
    if (!scTracks.length) return [];

    const byUrl = new Map(scTracks.map((t) => [t.permalinkUrl, t]));
    const popularityByUrl = new Map(
      scTracks.map((t) => [
        t.permalinkUrl,
        { plays: t.playbackCount ?? 0, verified: Boolean(t.verified) },
      ]),
    );
    const candidates = scTracks.map((t) => this.toCandidateTrack(t));
    let orderedCandidates = candidates;
    if (credit) {
      const creditTerm = [credit.artist, credit.title]
        .filter(Boolean)
        .join(" ");
      const ranked = rankSearchTracks(creditTerm, candidates, {
        targetDurationMs: credit.length,
        artist: credit.artist,
        title: credit.title,
        popularityByUrl,
      });
      const exact = matchCredit(credit, candidates);
      orderedCandidates = exact
        ? [exact, ...ranked.filter((t) => t.id !== exact.id)]
        : ranked;
    } else if (searchQuery) {
      orderedCandidates = rankSearchTracks(searchQuery, candidates, {
        popularityByUrl,
      });
    }

    if (metadataOnly) {
      return orderedCandidates.slice(0, 10);
    }

    const toMaterialize =
      identifier.startsWith("scsearch:") || searchQuery || credit
        ? orderedCandidates.slice(0, 2)
        : orderedCandidates.slice(0, 10);

    const out: Track[] = [];
    for (const candidate of toMaterialize) {
      const rawSc = candidate.url ? byUrl.get(candidate.url) : undefined;
      if (!rawSc) continue;
      let localPath: string;
      try {
        localPath = await this.soundcloud.acquireTrackAudio(rawSc, this.media);
      } catch {
        continue;
      }
      for (const node of localNodes.slice(0, 2)) {
        try {
          const res = await node.resolve(localPath);
          if (res?.loadType === LoadType.TRACK && res.data) {
            const loaded = normalize(res.data, "", "local");
            out.push({
              ...loaded,
              title: candidate.title,
              artist: candidate.artist,
              durationMs:
                loaded.durationMs > 0
                  ? loaded.durationMs
                  : candidate.durationMs,
              source: "soundcloud",
              url: candidate.url,
              ...(candidate.artwork ? { artwork: candidate.artwork } : {}),
              ...(credit?.album ? { album: credit.album } : {}),
              ...(typeof credit?.explicit === "boolean"
                ? { explicit: credit.explicit }
                : {}),
            });
            break;
          }
        } catch {
          // Try next local node
        }
      }
      if (
        out.length &&
        (credit || searchQuery || identifier.startsWith("scsearch:"))
      ) {
        return out;
      }
    }
    return out;
  }

  private async resolveRoutes(
    routes: Route[],
    nodes: ResolverNode[],
    credit?: Credit,
    searchQuery?: string,
    metadataOnly = false,
  ): Promise<Track[]> {
    let attempted = false;
    let failures = 0;
    const now = Date.now();
    for (const route of routes) {
      const isScRoute = route.source === "soundcloud";
      const hasDirectSc =
        isScRoute &&
        Boolean(this.soundcloud && this.media) &&
        (metadataOnly || nodes.some((n) => n.available.includes("local")));

      for (const node of nodes
        .filter((n) => n.available.includes(route.source))
        .slice(0, 2)) {
        if (isScRoute && (this.lavalinkScFailed.get(node.name) ?? 0) > now) {
          continue;
        }
        attempted = true;
        let response: LavalinkResponse | undefined;
        try {
          response = await node.resolve(route.identifier);
        } catch {
          if (isScRoute) this.lavalinkScFailed.set(node.name, now + 900_000);
          failures++;
          continue;
        }
        if (response?.loadType === LoadType.ERROR) {
          if (isScRoute) this.lavalinkScFailed.set(node.name, now + 900_000);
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
            const match =
              matchCredit(credit, tracks) ??
              rankSearchTracks(
                [credit.artist, credit.title].filter(Boolean).join(" "),
                tracks,
                {
                  targetDurationMs: credit.length,
                  artist: credit.artist,
                  title: credit.title,
                },
              ).find(
                (t) =>
                  !credit.length ||
                  Math.abs(credit.length - t.durationMs) <= 25_000,
              );
            if (match) {
              return [
                {
                  ...match,
                  ...(credit.album && !match.album
                    ? { album: credit.album }
                    : {}),
                  ...(typeof credit.explicit === "boolean" &&
                  match.explicit === undefined
                    ? { explicit: credit.explicit }
                    : {}),
                },
              ];
            }
            continue;
          }
          if (response.loadType === LoadType.SEARCH && searchQuery) {
            return rankSearchTracks(searchQuery, tracks);
          }
          return tracks;
        }
      }

      if (hasDirectSc) {
        attempted = true;
        try {
          const scResolved = await this.resolveSoundCloudDirect(
            route.identifier,
            nodes,
            credit,
            searchQuery,
            metadataOnly,
          );
          if (scResolved.length) return scResolved;
        } catch {
          failures++;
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
