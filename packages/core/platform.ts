import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { EventEmitter } from "node:events";
import {
  transition,
  position,
  queueDuration,
  SpotifyApiError,
  SpotifyClient,
  isShortSpotifyUrl,
  parseSpotifyTarget,
  sealSpotifyToken,
  openSpotifyToken,
  type Action,
  type ImportProgress,
  type PlayerState,
  type ProgressiveSearchResult,
  type Track,
} from "../engine/index.js";
import { EQ_PRESETS, FILTER_NAMES } from "../engine/filters.js";
import { actions } from "./actions.js";
import { authorize } from "./access.js";
import {
  parsePlaylistImport,
  type PlaylistImportItem,
} from "./playlist-import.js";
import {
  PublicError,
  type Actor,
  type Args,
  type PanelRef,
  type Platform,
  type Result,
  type Settings,
  type Snapshot,
  type NodeView,
} from "./contracts.js";
import {
  configure,
  configureNoPrefix,
  id,
  str,
  num,
  flag,
  one,
} from "./settings.js";
import { Store, json, type Tx } from "./store.js";
import { library, recordListen, publicTrack } from "./library.js";
import { lyrics } from "./lyrics.js";
import type { Transient } from "./transient.js";

export interface AudioNodeStatus {
  name: string;
  ready: boolean;
  players: number;
  latencyMs: number;
  draining: boolean;
  region?: string;
  circuitOpen?: boolean;
  cpuLoad?: number;
  memoryUsedRatio?: number;
}

export interface Audio {
  readonly spotify?: SpotifyClient;
  drain?(name: string, enabled: boolean): Promise<void>;
  setTransientVolume?(guildId: string, volume: number): Promise<void>;
  search(
    query: string,
    requester: string,
    sources?: string[],
    spotifyUserToken?: string,
    metadataOnly?: boolean,
  ): Promise<Track[]>;
  searchProgressive?(
    query: string,
    requester: string,
    opts?: {
      sources?: string[];
      maxPlaylist?: number;
      signal?: AbortSignal;
      spotifyUserToken?: string;
    },
  ): Promise<ProgressiveSearchResult>;
  resolveImportProgressive?(
    items: PlaylistImportItem[],
    requester: string,
    opts?: {
      sources?: string[];
      maxPlaylist?: number;
      signal?: AbortSignal;
    },
  ): Promise<ProgressiveSearchResult>;
  recommend(
    s: PlayerState,
    user: string,
    sources?: string[],
  ): Promise<Track | null>;
  sync(id: string, s: PlayerState, prev?: PlayerState): Promise<void>;
  nodes(): AudioNodeStatus[];
}

export interface Hooks {
  owners: string[];
  owns(guild: string): boolean;
  log(scope: string, error: unknown): void;
  shutdown(): void;
  spotifySecret?: string;
  lyrics: { directory?: string; endpoint?: string; token?: string };
  actor?(guild: string, user: string): Promise<Actor>;
  audit?(
    guildId: string,
    channelId: string,
    actorId: string,
    command: string,
  ): Promise<void>;
  metric?(name: string, seconds: number): void;
  count?(command: string, ok: boolean): void;
  cacheHit?(layer: string, hit: boolean): void;
  onPlaybackNotice?(
    guildId: string,
    voiceChannelId: string | null,
    fallbackChannelId: string | null,
    message: string,
  ): Promise<void>;
}

const personal = (c: string) =>
  c.startsWith("privacy ") ||
  c.startsWith("playlist ") ||
  [
    "queue save",
    "queue load",
    "favorite",
    "favorites",
    "unfavorite",
    "history",
    "recent",
    "profile",
    "listeningstats",
    "topartists",
    "toptracks",
  ].includes(c);

const browse = new Set([
  "queue view",
  "queue history",
  "queue export",
  "nowplaying",
  "settings",
  "prefix view",
  "status",
  "nodeinfo",
  "filter list",
]);

function formatDuration(ms: number) {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(secs / 60);
  return (
    (mins >= 60
      ? Math.floor(mins / 60) + ":" + String(mins % 60).padStart(2, "0")
      : String(mins)) +
    ":" +
    String(secs % 60).padStart(2, "0")
  );
}

export class MusicPlatform implements Platform {
  private readonly changes = new EventEmitter();
  private readonly lanes = new Map<string, Promise<unknown>>();
  private pending = 0;
  private readonly dirty = new Set<string>();
  private readonly warnings = new Map<string, string>();
  private readonly snapshots = new Map<
    string,
    { value: Snapshot; expires: number }
  >();
  private readonly panels = new Map<
    string,
    { value: PanelRef | null; expires: number }
  >();
  private readonly checkpoints = new Map<string, number>();
  private readonly samples = new Map<
    string,
    { id: string; last: number; total: number; paused: boolean }
  >();
  private readonly prefetch = new Map<
    string,
    { id: string; track: Promise<Track | null> }
  >();
  private readonly fades = new Map<string, ReturnType<typeof setInterval>>();
  private readonly crossfadeOut = new Set<string>();
  private readonly crossfadeActive = new Map<
    string,
    ReturnType<typeof setInterval>
  >();
  private readonly importGenerations = new Map<string, number>();
  private readonly activeImports = new Map<
    string,
    { controller: AbortController; progress: ImportProgress }
  >();
  private readonly spotifyRefreshes = new Map<string, Promise<string>>();
  private readonly sourceFailovers = new Set<string>();
  private readonly manualStopAt = new Map<string, number>();
  private readonly noticeThrottle = new Map<string, number>();
  private readonly retryTimer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(
    readonly store: Store,
    readonly cache: Transient,
    readonly audio: Audio,
    readonly hooks: Hooks,
  ) {
    this.changes.setMaxListeners(0);
    this.retryTimer = setInterval(() => {
      for (const id of [...this.dirty].slice(0, 16)) {
        if (!this.lanes.has(id)) {
          void this.serial(id, async () => {
            await this.apply(id, (await this.read(id)).state);
          }).catch((e) => hooks.log("audio.retry", e));
        }
      }
    }, 10000);
    this.retryTimer.unref();
  }

  private cacheSnapshot(id: string, snap: Snapshot) {
    this.snapshots.delete(id);
    this.snapshots.set(id, { value: snap, expires: Date.now() + 30000 });
    if (this.snapshots.size > 2000) {
      this.snapshots.delete(this.snapshots.keys().next().value!);
    }
  }
  async read(id: string): Promise<Snapshot> {
    const now = Date.now();
    const cached = this.snapshots.get(id);
    if (cached && cached.expires > now) {
      this.hooks.cacheHit?.("memory", true);
      return cached.value;
    }
    this.hooks.cacheHit?.("memory", false);
    const snap = await this.store.read(id);
    this.cacheSnapshot(id, snap);
    return snap;
  }
  warning(id: string) {
    return this.warnings.get(id) ?? null;
  }
  importProgress(id: string): ImportProgress | null {
    return this.activeImports.get(id)?.progress ?? null;
  }
  private cancelImport(id: string) {
    this.importGenerations.set(id, (this.importGenerations.get(id) ?? 0) + 1);
    const active = this.activeImports.get(id);
    if (active) {
      active.controller.abort();
      this.activeImports.delete(id);
    }
  }
  async getPanel(id: string): Promise<PanelRef | null> {
    const now = Date.now();
    const cached = this.panels.get(id);
    if (cached && cached.expires > now) return cached.value;
    const ref = await this.store.getPanel(id);
    this.panels.delete(id);
    this.panels.set(id, { value: ref, expires: now + 60000 });
    if (this.panels.size > 2000) {
      this.panels.delete(this.panels.keys().next().value!);
    }
    return ref;
  }
  async setPanel(id: string, p: PanelRef | null) {
    await this.store.setPanel(id, p);
    this.panels.delete(id);
    this.panels.set(id, { value: p, expires: Date.now() + 60000 });
  }
  async userLocale(id: string) {
    return (
      (
        await this.store.db.user.findUnique({
          where: { id },
          select: { locale: true },
        })
      )?.locale ?? null
    );
  }
  async activeGuilds() {
    return (await this.store.activeGuilds()).filter((id) =>
      this.hooks.owns(id),
    );
  }
  queuedTracks() {
    let count = 0;
    for (const entry of this.snapshots.values()) {
      if (entry.value.state.voiceChannelId || entry.value.state.current)
        count += entry.value.state.queue.length;
    }
    return count;
  }
  nodes(): NodeView[] {
    return this.audio.nodes().map((x) => ({
      name: x.name,
      online: x.ready,
      players: x.players,
      latencyMs: x.latencyMs,
      draining: x.draining,
      region: x.region,
      circuitOpen: x.circuitOpen,
      cpuLoad: x.cpuLoad,
      memoryUsedRatio: x.memoryUsedRatio,
    }));
  }
  subscribe(fn: (id: string) => void) {
    this.changes.on("change", fn);
    return () => {
      this.changes.off("change", fn);
    };
  }

  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (this.closed || !this.hooks.owns(id))
      return Promise.reject(
        new PublicError("This worker is unavailable for this server."),
      );
    if (this.pending >= 256)
      return Promise.reject(
        new PublicError("Player is busy. Try again shortly."),
      );
    this.pending++;
    const prior = this.lanes.get(id) ?? Promise.resolve();
    const result = prior.then(fn, fn);
    this.lanes.set(id, result);
    return result.finally(() => {
      this.pending--;
      if (this.lanes.get(id) === result) this.lanes.delete(id);
    });
  }

  private cancelCrossfade(id: string) {
    const timer = this.crossfadeActive.get(id);
    if (timer) clearInterval(timer);
    this.crossfadeActive.delete(id);
  }

  private startBoundaryFade(
    id: string,
    fromVol: number,
    toVol: number,
    seconds: number,
    trackId: string,
  ) {
    if (!this.audio.setTransientVolume || seconds <= 0) return;
    this.cancelCrossfade(id);
    const start = Date.now();
    const durationMs = Math.max(250, seconds * 1000);
    let busy = false;
    const step = () => {
      if (busy || this.closed) return;
      busy = true;
      const ratio = Math.min(1, (Date.now() - start) / durationMs);
      const nextVol = Math.round(fromVol + (toVol - fromVol) * ratio);
      void this.audio.setTransientVolume!(id, nextVol)
        .catch((e) => this.hooks.log("crossfade", e))
        .finally(() => {
          busy = false;
          if (ratio >= 1 || this.samples.get(id)?.id !== trackId)
            this.cancelCrossfade(id);
        });
    };
    const timer = setInterval(step, 250);
    timer.unref();
    this.crossfadeActive.set(id, timer);
    step();
  }

  private async apply(id: string, state: PlayerState, previous?: PlayerState) {
    const start = performance.now();
    const trackChanged = Boolean(
      state.current && previous?.current?.id !== state.current.id,
    );
    try {
      await this.audio.sync(
        id,
        state,
        this.dirty.has(id) ? undefined : previous,
      );
      this.dirty.delete(id);
      if (state.current) {
        const prior = this.samples.get(id);
        if (prior?.id !== state.current.id) {
          this.samples.set(id, {
            id: state.current.id,
            last: Date.now(),
            total: 0,
            paused: state.paused,
          });
          this.crossfadeOut.delete(id);
          this.cancelCrossfade(id);
        } else if (prior.paused !== state.paused) {
          prior.last = Date.now();
          prior.paused = state.paused;
        }
      }
      if (
        trackChanged &&
        (state.crossfadeSeconds ?? 0) > 0 &&
        !state.muted &&
        state.volume > 0 &&
        this.audio.setTransientVolume
      ) {
        await this.audio.setTransientVolume(id, 0).catch(() => {});
        this.startBoundaryFade(
          id,
          0,
          state.volume,
          Math.min(state.crossfadeSeconds!, 5),
          state.current!.id,
        );
      }
      if (
        previous?.current &&
        state.current &&
        previous.current.id !== state.current.id
      ) {
        this.hooks.metric?.("transition", (performance.now() - start) / 1000);
      }
    } catch (e) {
      this.dirty.add(id);
      this.hooks.log("audio.sync", e);
      throw new PublicError(
        "Player state was saved. The audio node is reconnecting.",
      );
    } finally {
      this.changes.emit("change", id);
    }
    if (!state.voiceChannelId) {
      this.checkpoints.delete(id);
      this.samples.delete(id);
      this.warnings.delete(id);
      this.crossfadeOut.delete(id);
      this.cancelCrossfade(id);
    }
    if (
      state.current &&
      state.autoplay &&
      !state.queue.length &&
      this.prefetch.get(id)?.id !== state.current.id
    ) {
      const track = this.read(id)
        .then((s) =>
          this.audio.recommend(state, "autoplay", s.settings.searchSources),
        )
        .catch((e) => {
          this.hooks.log("autoplay.resolve", e);
          return null;
        });
      this.prefetch.set(id, { id: state.current.id, track });
    }
    if (!state.autoplay || !state.current || state.queue.length)
      this.prefetch.delete(id);
  }

  async restore() {
    this.snapshots.clear();
    this.panels.clear();
    for (const id of await this.activeGuilds()) {
      if (this.closed) break;
      try {
        await this.serial(id, async () => {
          const snap = await this.store.read(id);
          const state = { ...snap.state, updatedAt: Date.now() };
          const rev = await this.store.transaction(id, (tx) =>
            this.store.persist(tx, id, state),
          );
          this.cacheSnapshot(id, {
            state,
            settings: snap.settings,
            revision: rev ?? snap.revision + 1,
          });
          await this.apply(id, state);
        });
      } catch (e) {
        this.hooks.log("audio.restore", e);
      }
    }
  }

  async checkpoint(id: string, ms: number, trackId: string) {
    if (this.closed || !this.hooks.owns(id)) return;
    const now = Date.now();
    const sample = this.samples.get(id);
    if (sample?.id !== trackId || sample.paused) return;
    sample.total += Math.min(8000, Math.max(0, now - sample.last));
    sample.last = now;
    if (sample.total >= 2000) this.warnings.delete(id);
    // Check boundary crossfade fade-out on every position update regardless of DB checkpoint throttle.
    const snap = await this.read(id).catch(() => null);
    const cf = snap?.state.crossfadeSeconds ?? 0;
    if (
      snap?.state.current?.id === trackId &&
      !snap.state.paused &&
      !snap.state.muted &&
      cf > 0 &&
      snap.state.queue.length > 0 &&
      snap.state.current.seekable &&
      !snap.state.current.isStream &&
      snap.state.current.durationMs > cf * 2000 &&
      ms >= snap.state.current.durationMs - cf * 1000 &&
      !this.crossfadeOut.has(id)
    ) {
      this.crossfadeOut.add(id);
      this.startBoundaryFade(id, snap.state.volume, 0, cf, trackId);
    }
    if ((this.checkpoints.get(id) ?? 0) + 15000 > now) return;
    this.checkpoints.set(id, now);
    await this.serial(id, () =>
      this.store.transaction(id, async (tx) => {
        const { state } = await this.store.read(id, tx);
        if (state.current?.id !== trackId || state.paused) return;
        await tx.playerSession.update({
          where: { guildId: id },
          data: {
            document: json({ ...state, positionMs: ms, updatedAt: now }),
          },
        });
        const cached = this.snapshots.get(id);
        if (cached && cached.value.state.current?.id === trackId) {
          this.cacheSnapshot(id, {
            ...cached.value,
            state: { ...state, positionMs: ms, updatedAt: now },
          });
        }
      }),
    );
  }

  private emitPlaybackNotice(
    guildId: string,
    voiceChannelId: string | null,
    fallbackChannelId: string | null,
    message: string,
  ) {
    if (!this.hooks.onPlaybackNotice || this.closed) return;
    const now = Date.now();
    if ((this.noticeThrottle.get(guildId) ?? 0) > now) return;
    this.noticeThrottle.set(guildId, now + 15_000);
    if (this.noticeThrottle.size > 500) {
      this.noticeThrottle.delete(this.noticeThrottle.keys().next().value!);
    }
    void this.hooks
      .onPlaybackNotice(guildId, voiceChannelId, fallbackChannelId, message)
      .catch((e) => this.hooks.log("playback.notice", e));
  }

  private async recoverFailedPlayback(
    id: string,
    failedTrack: Track,
    voiceChannelId: string,
    settings: Settings,
    warningMsg: string,
  ): Promise<void> {
    const failedSource =
      failedTrack.source === "ytmusic" ? "youtube" : failedTrack.source;
    const isFailedFamily = (s: string) =>
      s === failedTrack.source ||
      s === failedSource ||
      (failedSource === "youtube" && (s === "youtube" || s === "ytmusic"));
    const candidateSources = settings.searchSources.filter(
      (s) => s !== "spotify" && !isFailedFamily(s),
    );
    if (
      failedSource !== "soundcloud" &&
      !candidateSources.includes("soundcloud")
    ) {
      candidateSources.push("soundcloud");
    }
    if (!candidateSources.length) {
      this.emitPlaybackNotice(
        id,
        voiceChannelId,
        settings.fallbackChannelId,
        warningMsg,
      );
      return;
    }

    const query = [failedTrack.artist, failedTrack.title]
      .filter((p) => p && !/^unknown artist$/i.test(p))
      .join(" ")
      .slice(0, 200);
    if (!query) return;

    const startedAt = Date.now();
    let replacement: Track | undefined;
    try {
      const results = await this.audio.search(
        query,
        failedTrack.requestedBy,
        candidateSources,
      );
      replacement = results.find(
        (t) =>
          Boolean(t.encoded) &&
          (settings.allowExplicit || t.explicit === false),
      );
    } catch {
      replacement = undefined;
    }

    if (!replacement) {
      this.emitPlaybackNotice(
        id,
        voiceChannelId,
        settings.fallbackChannelId,
        `Playback failed for **${failedTrack.title.slice(0, 80)}** (${warningMsg.replace(/^Playback failed:\s*/i, "")}). No fallback stream was found; try another song or \`/setup sources\`.`,
      );
      return;
    }

    await this.serial(id, async () => {
      if (this.closed || (this.manualStopAt.get(id) ?? 0) >= startedAt) return;
      const recovered = await this.store.transaction(id, async (tx) => {
        const snap = await this.store.read(id, tx);
        if (!snap.state.voiceChannelId) return;
        const freshTrack: Track = { ...replacement!, id: randomUUID() };
        const next = transition(
          snap.state,
          { type: "add", tracks: [freshTrack], next: true },
          Date.now(),
          snap.settings,
        );
        const rev = await this.store.persist(tx, id, next);
        return {
          before: snap.state,
          next,
          settings: snap.settings,
          revision: rev ?? snap.revision + 1,
        };
      });
      if (!recovered) return;
      this.cacheSnapshot(id, {
        state: recovered.next,
        settings: recovered.settings,
        revision: recovered.revision,
      });
      this.warnings.set(
        id,
        "Switched to alternate stream: " + replacement!.title.slice(0, 80),
      );
      await this.apply(id, recovered.next, recovered.before);
    });
  }

  async ended(
    id: string,
    trackId: string,
    reason: "finished" | "failed",
    detail?: string,
  ) {
    let failoverTask:
      | {
          track: Track;
          voiceChannelId: string;
          settings: Settings;
          warningMsg: string;
        }
      | undefined;
    await this.serial(id, async () => {
      const sample = this.samples.get(id);
      const playedMs = sample?.id === trackId ? sample.total : 0;
      const pre = this.prefetch.get(id);
      const candidate =
        reason === "finished" && pre?.id === trackId ? await pre.track : null;
      const result = await this.store.transaction(id, async (tx) => {
        const snap = await this.store.read(id, tx);
        if (snap.state.current?.id !== trackId) return;
        let next = transition(snap.state, { type: "ended", reason, trackId });
        if (
          !next.current &&
          next.autoplay &&
          candidate &&
          (snap.settings.allowExplicit || candidate.explicit === false)
        ) {
          next = transition(
            next,
            { type: "add", tracks: [candidate] },
            Date.now(),
            snap.settings,
          );
        }
        await this.account(tx, id, snap.state, next);
        const rev = await this.store.persist(tx, id, next);
        return {
          before: snap.state,
          next,
          settings: snap.settings,
          revision: rev ?? snap.revision + 1,
        };
      });
      if (result) {
        this.cacheSnapshot(id, {
          state: result.next,
          settings: result.settings,
          revision: result.revision,
        });
        if (reason === "failed") {
          const safe = detail
            ?.replace(/\bhttps?:\/\/\S+/gi, "[link]")
            .replace(/\bon\s+[A-Za-z0-9._-]+(?:\s*\([^)]*\))?\.?/gi, "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 120);
          const warningMsg =
            safe &&
            !/(exception|stack|at\s+\w+\.|ECONN|ERR_|:\d{2,5})/i.test(safe)
              ? "Playback failed: " + safe
              : "This track is unavailable. Advancing to the next track.";
          this.warnings.set(id, warningMsg);

          if (
            playedMs < 15_000 &&
            !this.sourceFailovers.has(trackId) &&
            result.before.current &&
            result.before.voiceChannelId
          ) {
            this.sourceFailovers.add(trackId);
            if (this.sourceFailovers.size > 500) {
              this.sourceFailovers.delete(
                this.sourceFailovers.values().next().value!,
              );
            }
            failoverTask = {
              track: result.before.current,
              voiceChannelId: result.before.voiceChannelId,
              settings: result.settings,
              warningMsg,
            };
          }
        } else {
          this.warnings.delete(id);
        }
        await this.apply(id, result.next, result.before);
      }
    });
    if (failoverTask) {
      void this.recoverFailedPlayback(
        id,
        failoverTask.track,
        failoverTask.voiceChannelId,
        failoverTask.settings,
        failoverTask.warningMsg,
      ).catch((e) => this.hooks.log("playback.failover", e));
    }
  }

  private async account(
    tx: Tx,
    id: string,
    before: PlayerState,
    after: PlayerState,
  ) {
    const sample = this.samples.get(id);
    if (before.current && before.current.id !== after.current?.id) {
      if (sample?.id === before.current.id)
        await recordListen(tx, id, before.current, sample.total);
      this.samples.delete(id);
    }
  }

  private async voiceChange(id: string, old: string, op: Action) {
    await this.serial(id, async () => {
      const s = await this.store.transaction(id, async (tx) => {
        const snap = await this.store.read(id, tx);
        if (
          snap.state.voiceChannelId !== old &&
          !(
            op.type === "leave" &&
            !snap.state.voiceChannelId &&
            (snap.state.current || snap.state.queue.length)
          )
        )
          return;
        const next = transition(snap.state, op);
        await this.account(tx, id, snap.state, next);
        const rev = await this.store.persist(tx, id, next);
        return {
          next,
          settings: snap.settings,
          revision: rev ?? snap.revision + 1,
        };
      });
      if (s) {
        this.cacheSnapshot(id, {
          state: s.next,
          settings: s.settings,
          revision: s.revision,
        });
        await this.apply(id, s.next);
      }
    });
  }

  voiceGone(id: string, old: string) {
    this.manualStopAt.set(id, Date.now());
    this.cancelImport(id);
    return this.voiceChange(id, old, { type: "leave" });
  }
  voiceMoved(id: string, old: string, next: string) {
    return this.voiceChange(id, old, { type: "join", channelId: next });
  }

  async removeGuild(id: string) {
    this.cancelImport(id);
    await this.serial(id, async () => {
      const { state } = await this.read(id);
      if (state.voiceChannelId)
        await this.audio.sync(id, transition(state, { type: "leave" }), state);
      await this.store.db.guild.deleteMany({ where: { id } });
      this.store.forgetGuild?.(id);
      this.snapshots.delete(id);
      this.panels.delete(id);
      this.dirty.delete(id);
      this.warnings.delete(id);
      this.samples.delete(id);
      this.prefetch.delete(id);
      this.checkpoints.delete(id);
      this.crossfadeOut.delete(id);
      this.cancelCrossfade(id);
      this.cancelFade(id);
    });
  }

  private async lookup(
    query: string,
    actor: string,
    s: Settings,
    spotifyUserToken?: string,
    metadataOnly = false,
  ) {
    const cacheable =
      !URL.canParse(query) && !spotifyUserToken && !metadataOnly;
    const cacheTerm = cacheable ? query.toLowerCase() : query;
    const key = this.cache.searchKey(cacheTerm, s.searchSources);
    let tracks: Track[];
    const found = cacheable
      ? await this.cache.key(key).catch(() => null)
      : null;
    if (found) {
      this.hooks.cacheHit?.("redis", true);
      tracks = JSON.parse(found) as Track[];
    } else {
      if (cacheable) this.hooks.cacheHit?.("redis", false);
      const start = performance.now();
      tracks = await this.audio.search(
        query,
        actor,
        s.searchSources,
        spotifyUserToken,
        metadataOnly,
      );
      this.hooks.metric?.("search", (performance.now() - start) / 1000);
      if (cacheable && tracks.length) {
        await this.cache
          .put(
            key,
            JSON.stringify(
              tracks
                .slice(0, 25)
                .map((t) => ({ ...t, requestedBy: "", id: "" })),
            ),
            300,
          )
          .catch(() => {});
      }
    }
    return tracks
      .filter((t) => s.allowExplicit || t.explicit === false)
      .map((t) => ({ ...t, requestedBy: actor, id: randomUUID() }));
  }

  private spotifySecret(): string {
    return this.hooks.spotifySecret ?? "rainfall-spotify-dev-secret-change-me";
  }

  private safeEqualStr(a: string, b: string): boolean {
    const ab = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    return ab.length === bb.length && timingSafeEqual(ab, bb);
  }

  private async refreshSpotifyAccount(
    userId: string,
    encryptedRefresh: string,
  ): Promise<string> {
    const existing = this.spotifyRefreshes.get(userId);
    if (existing) return existing;
    const p = (async () => {
      const spotify = this.audio.spotify;
      if (!spotify) {
        throw new SpotifyApiError(
          400,
          "config",
          "Spotify OAuth is not configured on this server.",
        );
      }
      if (!encryptedRefresh) {
        await this.store.db.spotifyAccount
          .deleteMany({ where: { userId } })
          .catch(() => {});
        throw new SpotifyApiError(
          401,
          "token_invalid",
          "Your Spotify session expired. Run /spotify connect to re-link your account.",
        );
      }
      const secret = this.spotifySecret();
      let refreshToken: string;
      try {
        refreshToken = openSpotifyToken(secret, encryptedRefresh);
      } catch {
        await this.store.db.spotifyAccount
          .deleteMany({ where: { userId } })
          .catch(() => {});
        throw new SpotifyApiError(
          401,
          "token_invalid",
          "Stored Spotify session could not be read. Run /spotify connect to re-link your account.",
        );
      }
      if (!refreshToken) {
        await this.store.db.spotifyAccount
          .deleteMany({ where: { userId } })
          .catch(() => {});
        throw new SpotifyApiError(
          401,
          "token_invalid",
          "Your Spotify session expired. Run /spotify connect to re-link your account.",
        );
      }
      try {
        const refreshed = await spotify.refreshUserToken(refreshToken);
        await this.store.db.spotifyAccount.updateMany({
          where: { userId },
          data: {
            encryptedAccess: sealSpotifyToken(secret, refreshed.accessToken),
            encryptedRefresh: sealSpotifyToken(
              secret,
              refreshed.refreshToken ?? refreshToken,
            ),
            expiresAt: new Date(refreshed.expiresAt),
            ...(refreshed.scope ? { scope: refreshed.scope } : {}),
          },
        });
        return refreshed.accessToken;
      } catch (err) {
        if (err instanceof SpotifyApiError && err.kind === "token_invalid") {
          await this.store.db.spotifyAccount
            .deleteMany({ where: { userId } })
            .catch(() => {});
        }
        throw err;
      }
    })().finally(() => {
      if (this.spotifyRefreshes.get(userId) === p) {
        this.spotifyRefreshes.delete(userId);
      }
    });
    this.spotifyRefreshes.set(userId, p);
    return p;
  }

  private async spotifyUserToken(
    userId: string,
    forceRefresh = false,
  ): Promise<string | undefined> {
    const account = await this.store.db.spotifyAccount.findUnique({
      where: { userId },
    });
    if (!account) return undefined;
    if (!forceRefresh && account.expiresAt.getTime() > Date.now() + 30_000) {
      try {
        return openSpotifyToken(this.spotifySecret(), account.encryptedAccess);
      } catch {
        // Fall through to refresh attempt using stored refresh token.
      }
    }
    return this.refreshSpotifyAccount(userId, account.encryptedRefresh);
  }

  private async startSpotifyConnect(userId: string): Promise<Result> {
    const spotify = this.audio.spotify;
    if (!spotify?.oauthConfigured) {
      throw new PublicError(
        "Spotify user sign-in is not configured on this server.",
      );
    }
    const existing = await this.store.db.spotifyAccount.findUnique({
      where: { userId },
      select: { userId: true },
    });
    const state = randomBytes(24).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const secret = this.spotifySecret();
    await this.cache.put(
      "spflow:" + state,
      JSON.stringify({
        userId,
        state,
        verifier: sealSpotifyToken(secret, verifier),
      }),
      600,
    );
    const url = spotify.authorizeUrl(
      state,
      challenge,
      "playlist-read-private playlist-read-collaborative user-read-private",
      Boolean(existing),
    );
    return {
      message:
        "Public Spotify playlists already play directly without connecting an account (linking is only needed for private/collaborative playlists).\n" +
        "1. Open the Spotify sign-in link below and approve access.\n" +
        "2. After approving, copy the final browser address bar URL (even if localhost says refused to connect) and click **Complete Spotify Sign-In**.\n" +
        "Expires in 10 minutes. Tokens are encrypted and stored only for your Discord account.",
      data: {
        authorizeUrl: url,
        state,
      },
    };
  }

  async completeSpotifyOAuth(params: {
    code: string;
    state: string;
    expectedUserId?: string;
  }): Promise<Result> {
    const spotify = this.audio.spotify;
    if (!spotify?.oauthConfigured) {
      throw new PublicError("Spotify OAuth is not configured on this server.");
    }
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(params.state) || !params.code.trim()) {
      throw new PublicError(
        "Invalid Spotify OAuth callback parameters. Run /spotify connect again.",
      );
    }
    const raw = await this.cache.take("spflow:" + params.state);
    if (!raw) {
      throw new PublicError(
        "This Spotify sign-in link expired or has already been used. Run /spotify connect again.",
      );
    }
    let stored: { userId: string; state: string; verifier: string };
    try {
      stored = JSON.parse(raw) as {
        userId: string;
        state: string;
        verifier: string;
      };
    } catch {
      throw new PublicError("Invalid Spotify authorization session.");
    }
    if (!this.safeEqualStr(stored.state, params.state)) {
      throw new PublicError("Spotify OAuth state mismatch.");
    }
    if (
      params.expectedUserId &&
      !this.safeEqualStr(stored.userId, params.expectedUserId)
    ) {
      throw new PublicError(
        "This Spotify authorization belongs to a different Discord account. Run /spotify connect yourself.",
      );
    }
    const secret = this.spotifySecret();
    const verifier = openSpotifyToken(secret, stored.verifier);
    const tokens = await spotify
      .exchangeCode(params.code.trim(), verifier)
      .catch((err) => {
        if (err instanceof SpotifyApiError) throw new PublicError(err.message);
        throw err;
      });
    let profile: Awaited<ReturnType<typeof spotify.fetchProfile>> | undefined;
    try {
      profile = await spotify.fetchProfile(tokens.accessToken);
    } catch (err) {
      if (err instanceof SpotifyApiError && err.kind === "restricted") {
        throw new PublicError(
          "Spotify blocked this account in Development Mode (HTTP 403). Ask the bot owner to add your Spotify email under User Management in Spotify Developer Dashboard, or play public Spotify playlists directly without linking.",
        );
      }
      profile = undefined;
    }
    const prior = await this.store.db.spotifyAccount.findUnique({
      where: { userId: stored.userId },
      select: { encryptedRefresh: true },
    });
    const encryptedRefresh = tokens.refreshToken
      ? sealSpotifyToken(secret, tokens.refreshToken)
      : (prior?.encryptedRefresh ?? "");
    const scope =
      tokens.scope ??
      "playlist-read-private playlist-read-collaborative user-read-private";
    await this.store.db.user.upsert({
      where: { id: stored.userId },
      create: { id: stored.userId },
      update: {},
    });
    await this.store.db.spotifyAccount.upsert({
      where: { userId: stored.userId },
      create: {
        userId: stored.userId,
        encryptedAccess: sealSpotifyToken(secret, tokens.accessToken),
        encryptedRefresh,
        expiresAt: new Date(tokens.expiresAt),
        scope,
        displayName: profile?.displayName ?? null,
        product: profile?.product ?? null,
      },
      update: {
        encryptedAccess: sealSpotifyToken(secret, tokens.accessToken),
        encryptedRefresh,
        expiresAt: new Date(tokens.expiresAt),
        scope,
        displayName: profile?.displayName ?? null,
        product: profile?.product ?? null,
      },
    });
    const label = profile?.displayName ?? "Spotify account";
    return {
      message: `Connected Spotify (${label}). You can now play playlists you own or collaborate on with \`/play\`, or import CSV/TXT files anytime.`,
      data: {
        connected: true,
        displayName: profile?.displayName ?? null,
        product: profile?.product ?? null,
      },
    };
  }

  private async completeSpotifyInput(
    userId: string,
    rawInput: string,
  ): Promise<Result> {
    const trimmed = rawInput
      .replace(/\r?\n/g, "")
      .trim()
      .replace(/^<(.+)>$/, "$1")
      .replace(/^["']|["']$/g, "")
      .trim();
    let code = "";
    let state = "";
    if (/^https?:\/\//i.test(trimmed)) {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new PublicError(
          "Paste the full redirect URL from your browser address bar.",
        );
      }
      const err = parsed.searchParams.get("error");
      if (err) {
        throw new PublicError(
          err === "access_denied"
            ? "Spotify authorization was cancelled."
            : "Spotify authorization failed.",
        );
      }
      code = parsed.searchParams.get("code") ?? "";
      state = parsed.searchParams.get("state") ?? "";
    } else {
      const qs = new URLSearchParams(trimmed.replace(/^\?/, ""));
      code = qs.get("code") ?? "";
      state = qs.get("state") ?? "";
    }
    return this.completeSpotifyOAuth({ code, state, expectedUserId: userId });
  }

  private async spotifyStatus(userId: string): Promise<Result> {
    const spotify = this.audio.spotify;
    const account = await this.store.db.spotifyAccount.findUnique({
      where: { userId },
      select: {
        userId: true,
        expiresAt: true,
        scope: true,
        displayName: true,
        product: true,
        updatedAt: true,
      },
    });
    if (!account) {
      return {
        message:
          "Spotify account · Not connected\n" +
          (spotify?.oauthConfigured
            ? "Run `/spotify connect` to link your own Spotify account for personal private playlists.\n"
            : "Spotify OAuth is not configured on this server yet.\n") +
          "Public Spotify playlists, tracks, albums, artists, and CSV/TXT playlist imports work without linking.",
        data: { connected: false },
      };
    }
    const active = account.expiresAt.getTime() > Date.now() + 30_000;
    return {
      message:
        `Spotify account · Connected (${account.displayName || "Linked user"})\n` +
        `Token status · ${active ? "Active (auto-refresh enabled)" : "Ready to auto-refresh on next playlist request"}\n` +
        `Scopes · ${account.scope}\n` +
        "Supported playlists · Owned & collaborative playlists accessible to your Spotify account\n" +
        "Note · Third-party public or editorial playlists can still return 403 under Spotify Development Mode API policy (use CSV/TXT import if blocked).",
      data: {
        connected: true,
        displayName: account.displayName,
        expiresAt: account.expiresAt.toISOString(),
        scope: account.scope,
      },
    };
  }

  private async spotifyDisconnect(userId: string): Promise<Result> {
    const res = await this.store.db.spotifyAccount.deleteMany({
      where: { userId },
    });
    return {
      message: res.count
        ? "Disconnected your Spotify account and deleted encrypted tokens."
        : "No Spotify account was connected to your Discord profile.",
      data: { disconnected: res.count > 0 },
    };
  }

  private async executeSpotify(
    cmd: string,
    a: Args,
    userId: string,
  ): Promise<Result> {
    if (cmd === "spotify connect") return this.startSpotifyConnect(userId);
    if (cmd === "spotify complete") {
      return this.completeSpotifyInput(userId, str(a, "redirect", 4096));
    }
    if (cmd === "spotify status") return this.spotifyStatus(userId);
    if (cmd === "spotify disconnect") return this.spotifyDisconnect(userId);
    throw new PublicError("Unknown Spotify command.");
  }

  private async runWithSpotifyToken<T>(
    userId: string,
    fn: (token: string | undefined) => Promise<T>,
  ): Promise<T> {
    const token = await this.spotifyUserToken(userId, false);
    try {
      return await fn(token);
    } catch (err) {
      if (
        err instanceof SpotifyApiError &&
        err.kind === "token_invalid" &&
        token
      ) {
        const refreshed = await this.spotifyUserToken(userId, true);
        if (refreshed) return await fn(refreshed);
      }
      if (
        err instanceof SpotifyApiError &&
        (err.kind === "restricted" || err.status === 403) &&
        token
      ) {
        try {
          return await fn(undefined);
        } catch {
          throw err;
        }
      }
      throw err;
    }
  }

  private async resolveImportEntry(
    item: PlaylistImportItem,
    user: string,
    s: Settings,
  ): Promise<Track[]> {
    const query =
      item.query ??
      [item.credit?.artist, item.credit?.title].filter(Boolean).join(" ");
    if (!query) return [];
    const found = await this.lookup(query, user, s);
    if (!found.length) return [];
    return item.credit
      ? [found[0]!]
      : URL.canParse(query) || /^spotify:/i.test(query)
        ? found
        : found.slice(0, 1);
  }

  private async resolve(
    cmd: string,
    a: Args,
    user: string,
    s: Settings,
  ): Promise<{
    tracks: Track[];
    progressive?: ProgressiveSearchResult;
  }> {
    if (cmd === "playlist import" || cmd === "queue import") {
      const formatHint =
        a.format === "csv" || a.format === "txt" || a.format === "json"
          ? a.format
          : "auto";
      const parsed = parsePlaylistImport(str(a, "urls", 262_144), {
        maxEntries:
          cmd === "queue import"
            ? Math.min(200, s.maxQueue)
            : Math.min(100, s.maxPlaylist),
        formatHint,
      });
      if (
        cmd === "queue import" &&
        this.audio.resolveImportProgressive &&
        parsed.items.length > 3
      ) {
        const progressive = await this.audio.resolveImportProgressive(
          parsed.items,
          user,
          { sources: s.searchSources, maxPlaylist: s.maxQueue },
        );
        const initial = progressive.initial.filter(
          (t) => s.allowExplicit || t.explicit === false,
        );
        if (!initial.length) {
          throw new PublicError("No eligible tracks matched from this import.");
        }
        return {
          tracks: initial,
          progressive: progressive.continueLoading ? progressive : undefined,
        };
      }
      if (parsed.items.length > 50 && cmd === "queue import") {
        throw new PublicError("Import up to 50 requests at once.");
      }
      const out: Track[] = [];
      for (const item of parsed.items) {
        const resolved = await this.resolveImportEntry(item, user, s);
        if (!resolved.length && parsed.items.length <= 2) {
          throw new PublicError("An import item could not be resolved.");
        }
        out.push(...resolved);
        if (out.length > Math.min(s.maxQueue, s.maxPlaylist)) {
          throw new PublicError("Import exceeds server limits.");
        }
      }
      if (!out.length) {
        throw new PublicError(
          "No playable tracks could be matched from this import.",
        );
      }
      return { tracks: out };
    }
    if (
      ![
        "playlist add",
        "play",
        "radio",
        "search",
        "queue add",
        "playnext",
      ].includes(cmd)
    )
      return { tracks: [] };
    const query = str(a, "query", 2048);
    const trimmed = query.trim();
    const isSpotifyQuery =
      Boolean(parseSpotifyTarget(trimmed)) || isShortSpotifyUrl(trimmed);
    if (
      ["play", "queue add", "radio"].includes(cmd) &&
      this.audio.searchProgressive &&
      (URL.canParse(query) || /^spotify:/i.test(trimmed))
    ) {
      const progressive = isSpotifyQuery
        ? await this.runWithSpotifyToken(user, (spotifyUserToken) =>
            this.audio.searchProgressive!(query, user, {
              sources: s.searchSources,
              maxPlaylist: s.maxPlaylist,
              spotifyUserToken,
            }),
          )
        : await this.audio.searchProgressive(query, user, {
            sources: s.searchSources,
            maxPlaylist: s.maxPlaylist,
          });
      const initial = progressive.initial.filter(
        (t) => s.allowExplicit || t.explicit === false,
      );
      return {
        tracks: initial,
        progressive: progressive.continueLoading ? progressive : undefined,
      };
    }
    const isSearch = cmd === "search";
    const tracks = isSpotifyQuery
      ? await this.runWithSpotifyToken(user, (spotifyUserToken) =>
          this.lookup(query, user, s, spotifyUserToken, isSearch),
        )
      : await this.lookup(query, user, s, undefined, isSearch);
    return {
      tracks:
        cmd === "search" || URL.canParse(query) || /^spotify:/i.test(trimmed)
          ? tracks
          : tracks.slice(0, 1),
    };
  }

  private view(cmd: string, a: Args, snap: Snapshot, actorId?: string): Result {
    const { settings: s, state: p } = snap;
    if (cmd === "prefix view") {
      const noPrefixSelf = actorId
        ? s.noPrefixUserIds.includes(actorId)
        : false;
      return {
        message:
          'Server prefix · "' +
          s.prefix +
          '"\nPrefix mode · ' +
          (s.prefixMode ? "enabled" : "disabled") +
          "\nYour no-prefix · " +
          (noPrefixSelf ? "enabled" : "disabled") +
          "\nNo-prefix members · " +
          s.noPrefixUserIds.length,
        data: {
          prefix: s.prefix,
          prefixMode: s.prefixMode,
          noPrefix: noPrefixSelf,
          noPrefixCount: s.noPrefixUserIds.length,
        },
      };
    }
    if (cmd === "settings") {
      return {
        message:
          "Default volume " +
          s.defaultVolume +
          "% · max volume " +
          s.maxVolume +
          "% · queue limit " +
          s.maxQueue +
          " · crossfade " +
          s.crossfadeSeconds +
          's · prefix "' +
          s.prefix +
          '" (' +
          (s.prefixMode ? "on" : "off") +
          ", " +
          s.noPrefixUserIds.length +
          " no-prefix) · language " +
          s.language +
          " · vote threshold " +
          s.votePercent +
          "% · sources " +
          s.searchSources.join(", "),
        data: s,
      };
    }
    if (cmd === "filter list") {
      return {
        message:
          "Audio filters · " +
          FILTER_NAMES.join(", ") +
          "\nEqualizer presets · " +
          Object.keys(EQ_PRESETS).join(", ") +
          "\nActive filters · " +
          (p.filters.join(", ") || "none"),
        data: {
          filters: FILTER_NAMES,
          eqPresets: Object.keys(EQ_PRESETS),
          active: p.filters,
        },
      };
    }
    if (cmd === "status" || cmd === "nodeinfo") {
      const n = this.nodes();
      return {
        message:
          n.filter((x) => x.online && !x.draining).length +
          " of " +
          n.length +
          " audio engines online." +
          (n.length
            ? "\n" +
              n
                .map(
                  (x, idx) =>
                    "Engine #" +
                    (idx + 1) +
                    " · " +
                    (x.circuitOpen
                      ? "recovering"
                      : x.online
                        ? x.draining
                          ? "draining"
                          : "online"
                        : "offline") +
                    " · " +
                    x.players +
                    " active · " +
                    (x.latencyMs ?? 0) +
                    " ms",
                )
                .join("\n")
            : ""),
        data: n.map((x, idx) => ({
          slot: idx + 1,
          online: x.online && !x.circuitOpen,
          players: x.players,
          latencyMs: x.latencyMs,
        })),
      };
    }
    if (cmd === "nowplaying") {
      return {
        message: p.current
          ? p.current.title +
            " — " +
            p.current.artist +
            " · " +
            Math.floor(position(p) / 1000) +
            "s / " +
            formatDuration(p.current.durationMs)
          : "The player is idle.",
      };
    }
    if (cmd === "queue export")
      return { message: "Queue export.", data: p.queue.map(publicTrack) };
    const query = String(a.query ?? "").toLowerCase();
    const source = cmd === "queue history" ? p.history : p.queue;
    const subset = source
      .map((t, i) => ({ t, i }))
      .filter(({ t }) =>
        (t.title + " " + t.artist).toLowerCase().includes(query),
      );
    const page = num({ ...a, page: a.page ?? 1 }, "page", 1, 10000);
    const rows = subset.slice((page - 1) * 10, page * 10);
    const { totalMs, liveCount } = queueDuration(source);
    const summary =
      cmd === "queue history"
        ? "History · " + source.length + " tracks"
        : "Queue · " +
          source.length +
          " tracks · " +
          formatDuration(totalMs) +
          (liveCount ? " (+" + liveCount + " live)" : "");
    const list = rows
      .map(({ t, i }) => i + 1 + ". " + t.title + " — " + t.artist)
      .join("\n");
    return {
      message: rows.length ? summary + "\n" + list : "No tracks on this page.",
      data: rows.map(({ t }) => publicTrack(t)),
    };
  }

  private readNoPrefix(
    a: Args,
    settings: Settings,
    actorId: string,
  ): Result | null {
    const op =
      a.action === undefined
        ? "status"
        : one(a, "action", [
            "add",
            "remove",
            "toggle",
            "status",
            "list",
            "clear",
          ] as const);
    if (op === "status") {
      const target = a.member === undefined ? actorId : id(a, "member");
      const enabled = settings.noPrefixUserIds.includes(target);
      return {
        message:
          (target === actorId
            ? "Your no-prefix mode is "
            : "No-prefix mode for <@" + target + "> is ") +
          (enabled ? "enabled." : "disabled."),
        data: { member: target, enabled },
      };
    }
    if (op === "list") {
      const members = settings.noPrefixUserIds;
      return {
        message: members.length
          ? "No-prefix members (" +
            members.length +
            "):\n" +
            members
              .slice(0, 50)
              .map((m, i) => i + 1 + ". <@" + m + ">")
              .join("\n") +
            (members.length > 50
              ? "\n…and " + (members.length - 50) + " more."
              : "")
          : "No members have no-prefix enabled in this server.",
        data: members.map((m) => ({ name: m })),
      };
    }
    return null;
  }

  private mutatePrefix(cmd: string, a: Args, s: Settings, actorId: string) {
    if (cmd === "prefix noprefix") {
      const op = one(a, "action", [
        "add",
        "remove",
        "toggle",
        "clear",
      ] as const);
      const target = a.member === undefined ? actorId : id(a, "member");
      const updated = configureNoPrefix(s, op, target);
      const label = target === actorId ? "you" : "<@" + target + ">";
      const message =
        op === "clear"
          ? "Cleared no-prefix access for " +
            updated.count +
            " member" +
            (updated.count === 1 ? "" : "s") +
            "."
          : updated.enabled
            ? updated.changed
              ? "Enabled no-prefix for " + label + "."
              : "No-prefix is already enabled for " + label + "."
            : updated.changed
              ? "Disabled no-prefix for " + label + "."
              : "No-prefix is not enabled for " + label + ".";
      return {
        settings: updated.changed ? updated.settings : null,
        reply: {
          message,
          data:
            op === "clear"
              ? { count: updated.count }
              : { member: target, enabled: updated.enabled },
        },
        notify: updated.changed,
      };
    }
    const op =
      cmd === "prefix set"
        ? "prefix"
        : cmd === "prefix mode"
          ? "prefixMode"
          : "prefixReset";
    const settings = configure(s, op, a, this.store.defaults);
    const message =
      cmd === "prefix set"
        ? 'Server prefix set to "' +
          settings.prefix +
          '".' +
          (settings.prefixMode
            ? ""
            : " Prefix mode is currently disabled; run /prefix mode enabled:true to enable.")
        : cmd === "prefix mode"
          ? settings.prefixMode
            ? 'Prefix mode enabled. Server prefix is "' + settings.prefix + '".'
            : "Prefix mode disabled. Slash commands and control panel remain active."
          : 'Server prefix reset to "' +
            settings.prefix +
            '" (prefix mode ' +
            (settings.prefixMode ? "enabled" : "disabled") +
            ").";
    return {
      settings,
      reply: {
        message,
        data: { prefix: settings.prefix, prefixMode: settings.prefixMode },
      },
      notify: true,
    };
  }

  async execute(
    id: string,
    actor: Actor,
    cmd: string,
    a: Args = {},
    requestId?: string,
  ): Promise<Result> {
    if (!this.hooks.owns(id) || this.closed)
      throw new PublicError("Server is unavailable.");
    const start = performance.now();
    let ok = false;
    try {
      const snap = await this.read(id);
      authorize(actor, cmd, snap.settings, snap.state, this.hooks.owners, a);
      if (browse.has(cmd)) {
        ok = true;
        return this.view(cmd, a, snap, actor.id);
      }
      if (cmd === "prefix noprefix") {
        const viewed = this.readNoPrefix(a, snap.settings, actor.id);
        if (viewed) {
          ok = true;
          return viewed;
        }
      }
      if (cmd.startsWith("dev ")) {
        const res = await this.operator(id, actor, cmd, a, requestId);
        ok = true;
        return res;
      }
      if ((await this.cache.key("maintenance")) === "1")
        throw new PublicError("The player is in maintenance mode.");
      const reading = [
        "favorites",
        "playlist list",
        "playlist view",
        "listeningstats",
        "toptracks",
        "topartists",
        "recent",
        "history",
        "profile",
        "privacy view",
        "spotify status",
        "spotify complete",
      ].includes(cmd);
      if (!reading)
        await this.cache.cooldown(
          actor.id,
          id,
          snap.settings.cooldownSeconds * 1000,
        );
      if (cmd.startsWith("spotify ")) {
        const res = await this.executeSpotify(cmd, a, actor.id);
        ok = true;
        return res;
      }
      if (cmd === "lyrics") {
        const t = snap.state.current;
        const hasArtist = a.artist !== undefined;
        const hasTitle = a.title !== undefined;
        const artist = hasArtist ? str(a, "artist", 500) : t?.artist;
        const title = hasTitle ? str(a, "title", 500) : t?.title;
        if (!artist || !title)
          throw new PublicError("Start a track or supply artist and title.");
        const res = await lyrics(
          artist,
          title,
          num({ ...a, page: a.page ?? 0 }, "page", 0, 1000),
          hasArtist || hasTitle ? 0 : position(snap.state),
          { ...this.hooks.lyrics, cache: this.cache },
        );
        ok = true;
        return res;
      }
      if (cmd === "recommend" || cmd === "discover") {
        let seed = snap.state;
        if (cmd === "discover") {
          const recent = await this.store.db.listen.findMany({
            where: { userId: actor.id },
            include: { track: true },
            orderBy: { createdAt: "desc" },
            take: 15,
          });
          if (recent.length) {
            seed = {
              ...seed,
              current: recent[0].track.document as unknown as Track,
              history: recent.map((x) => x.track.document as unknown as Track),
            };
          }
        }
        const t = await this.audio.recommend(
          seed,
          actor.id,
          snap.settings.searchSources,
        );
        if (!t || (!snap.settings.allowExplicit && t.explicit !== false))
          throw new PublicError("No eligible recommendation is available.");
        ok = true;
        return { message: t.title + " — " + t.artist, data: [publicTrack(t)] };
      }
      let tracks: Track[];
      let progressive: ProgressiveSearchResult | undefined;
      try {
        const resolved = await this.resolve(cmd, a, actor.id, snap.settings);
        tracks = resolved.tracks;
        progressive = resolved.progressive;
      } catch (e) {
        if (e instanceof PublicError) throw e;
        if (e instanceof SpotifyApiError) throw new PublicError(e.message);
        this.hooks.log("provider.resolve", e);
        throw new PublicError(
          "This source could not resolve the request. Check its availability, file format and server source settings.",
        );
      }
      if (cmd === "search") {
        ok = true;
        return {
          message:
            tracks
              .slice(0, 12)
              .map((t, i) => i + 1 + ". " + t.title + " — " + t.artist)
              .join("\n") || "No matching tracks.",
          data: tracks.slice(0, 25).map(publicTrack),
        };
      }
      if (this.hooks.actor && tracks.length)
        actor = await this.hooks.actor(id, actor.id);
      const out = await this.serial(id, async () => {
        const committed = await this.store.transaction(
          id,
          async (tx) => {
            const current = await this.store.read(id, tx);
            const { settings: s, state: before } = current;
            authorize(actor, cmd, s, before, this.hooks.owners, a);
            if (
              a.expectedRevision !== undefined &&
              Number(a.expectedRevision) !== current.revision
            ) {
              throw new PublicError(
                "The player changed. Refresh and try again.",
              );
            }
            await this.store.receipt(tx, requestId);
            const audit = () =>
              tx.auditLog.create({
                data: { guildId: id, actorId: actor.id, operation: cmd },
              });
            const saveSettings = (settings: Settings) =>
              tx.guildSettings.upsert({
                where: { guildId: id },
                create: { guildId: id, values: json(settings) },
                update: { values: json(settings) },
              });
            if (cmd.startsWith("prefix ")) {
              const res = this.mutatePrefix(cmd, a, s, actor.id);
              if (res.settings) {
                await saveSettings(res.settings);
                await audit();
              }
              return {
                reply: res.reply,
                notify: res.notify,
                snapshot: res.settings
                  ? {
                      state: before,
                      settings: res.settings,
                      revision: current.revision,
                    }
                  : undefined,
              };
            }
            if (cmd.startsWith("setup ")) {
              const settings = configure(
                s,
                cmd.slice(6),
                a,
                this.store.defaults,
              );
              if (settings.filters.some((x) => !FILTER_NAMES.includes(x)))
                throw new PublicError("Unknown default audio effect.");
              await saveSettings(settings);
              await audit();
              return {
                reply: { message: "Server settings saved." },
                notify: true,
                snapshot: {
                  state: before,
                  settings,
                  revision: current.revision,
                },
              };
            }
            let selected = tracks;
            let reply: Result = { message: "Player updated." };
            if (personal(cmd)) {
              const r = await library(
                tx,
                actor.id,
                cmd,
                a,
                before,
                s.maxPlaylist,
                tracks,
              );
              reply = r.result;
              if (!r.play) return { reply };
              selected = r.play;
            }
            let ops: Action[];
            if (cmd === "voteskip") {
              if (!before.current)
                throw new PublicError("Start a track first.");
              const votes = await this.cache.vote(
                id,
                before.current.id,
                actor.id,
              );
              const required = Math.max(
                1,
                Math.ceil(((actor.listeners ?? 1) * s.votePercent) / 100),
              );
              if (votes < required)
                return {
                  reply: {
                    message: votes + " of " + required + " votes to skip.",
                  },
                };
              ops = [{ type: "skip" }];
              reply = { message: "Vote passed. Skipped track." };
            } else if (cmd === "fade") {
              if (!before.current)
                throw new PublicError("Start a track first.");
              const direction = one(a, "direction", ["in", "out"] as const);
              const seconds = num(a, "seconds", 1, 30);
              await audit();
              return {
                reply: { message: "Volume fade started." },
                fade: {
                  direction,
                  seconds,
                  start: before.volume,
                  target: direction === "in" ? s.defaultVolume : 0,
                  track: before.current.id,
                },
              };
            } else {
              ops = actions(cmd, a, before, actor, selected);
            }
            if (
              !before.voiceChannelId &&
              ops[0]?.type === "join" &&
              (before.current || before.queue.length)
            ) {
              ops = [{ type: "leave" }, ...ops];
            }
            if (["stop", "clear", "leave"].includes(cmd)) {
              this.manualStopAt.set(id, Date.now());
              this.cancelImport(id);
            }
            let next = before;
            for (const op of ops) next = transition(next, op, Date.now(), s);
            if (selected.length && reply.message === "Player updated.") {
              reply = {
                message: progressive?.totalExpected
                  ? "Playing " +
                    selected[0].title +
                    " — importing " +
                    progressive.totalExpected +
                    " tracks in the background."
                  : "Added " +
                    selected.length +
                    " track" +
                    (selected.length === 1 ? "" : "s") +
                    ". " +
                    selected[0].title,
              };
            }
            await this.account(tx, id, before, next);
            const rev = await this.store.persist(tx, id, next);
            await audit();
            return {
              reply,
              before,
              next,
              settings: s,
              revision: rev ?? current.revision + 1,
            };
          },
          actor.id,
        );
        if (committed.snapshot) {
          this.cacheSnapshot(id, committed.snapshot);
        } else if (committed.next && committed.settings) {
          this.cacheSnapshot(id, {
            state: committed.next,
            settings: committed.settings,
            revision: committed.revision,
          });
        }
        if (
          (committed.next || committed.fade || committed.notify) &&
          snap.settings.logChannelId &&
          this.hooks.audit
        ) {
          void this.hooks
            .audit(id, snap.settings.logChannelId, actor.id, cmd)
            .catch((e) => this.hooks.log("discord.audit", e));
        }
        if (committed.fade) this.fade(id, committed.fade);
        if (committed.notify) this.changes.emit("change", id);
        if (committed.next) {
          if (
            ["leave", "stop", "volume", "mute", "unmute"].includes(cmd) ||
            committed.before?.current?.id !== committed.next.current?.id
          ) {
            this.cancelFade(id);
          }
          if (
            [
              "play",
              "playnext",
              "queue add",
              "radio",
              "playlist play",
              "queue load",
              "previous",
              "restart",
              "replay",
              "skip",
              "stop",
              "leave",
            ].includes(cmd)
          ) {
            this.warnings.delete(id);
          }
          await this.apply(id, committed.next, committed.before);
          if (progressive?.continueLoading && committed.next.voiceChannelId) {
            this.cancelImport(id);
            const gen = this.importGenerations.get(id) ?? 1;
            const controller = new AbortController();
            const expectedVoice = committed.next.voiceChannelId;
            const total = progressive.totalExpected ?? 1;
            const entry = {
              controller,
              progress: { total, loaded: 1, skipped: 0, active: true },
            };
            this.activeImports.set(id, entry);
            const maxQueue = Math.min(
              committed.settings?.maxQueue ?? snap.settings.maxQueue,
              committed.settings?.maxPlaylist ?? snap.settings.maxPlaylist,
            );
            void progressive
              .continueLoading({
                maxQueue,
                signal: controller.signal,
                onProgress: (prog) => {
                  if (this.importGenerations.get(id) !== gen) return;
                  if (prog.active) entry.progress = prog;
                  else this.activeImports.delete(id);
                  this.changes.emit("change", id);
                },
                onBatch: async (batch, prog) => {
                  if (
                    this.closed ||
                    controller.signal.aborted ||
                    this.importGenerations.get(id) !== gen
                  )
                    return;
                  entry.progress = prog;
                  await this.serial(id, async () => {
                    if (
                      this.closed ||
                      controller.signal.aborted ||
                      this.importGenerations.get(id) !== gen
                    )
                      return;
                    const res = await this.store.transaction(id, async (tx) => {
                      const cur = await this.store.read(id, tx);
                      if (
                        cur.state.voiceChannelId !== expectedVoice ||
                        controller.signal.aborted ||
                        this.importGenerations.get(id) !== gen
                      )
                        return;
                      const eligible = batch.filter(
                        (t) =>
                          cur.settings.allowExplicit || t.explicit === false,
                      );
                      const room = Math.max(
                        0,
                        cur.settings.maxQueue - cur.state.queue.length,
                      );
                      const toAdd = eligible.slice(0, room);
                      if (!toAdd.length) return;
                      const updated = transition(
                        cur.state,
                        { type: "add", tracks: toAdd },
                        Date.now(),
                        cur.settings,
                      );
                      const rev = await this.store.persist(tx, id, updated);
                      return {
                        before: cur.state,
                        next: updated,
                        settings: cur.settings,
                        revision: rev ?? cur.revision + 1,
                      };
                    });
                    if (res) {
                      this.cacheSnapshot(id, {
                        state: res.next,
                        settings: res.settings,
                        revision: res.revision,
                      });
                      await this.apply(id, res.next, res.before);
                    }
                  });
                },
              })
              .catch((e) => {
                if (this.importGenerations.get(id) === gen) {
                  this.activeImports.delete(id);
                  this.changes.emit("change", id);
                }
                if (!controller.signal.aborted) {
                  this.hooks.log("playlist.progressive", e);
                }
              })
              .finally(() => {
                if (this.importGenerations.get(id) === gen) {
                  this.activeImports.delete(id);
                  this.changes.emit("change", id);
                }
              });
          }
        }
        return committed.reply;
      });
      ok = true;
      return out;
    } finally {
      this.hooks.metric?.("command", (performance.now() - start) / 1000);
      this.hooks.count?.(cmd, ok);
    }
  }

  private cancelFade(id: string) {
    clearInterval(this.fades.get(id));
    this.fades.delete(id);
  }

  private fade(
    id: string,
    f: {
      direction: string;
      seconds: number;
      start: number;
      target: number;
      track: string;
    },
  ) {
    this.cancelFade(id);
    const start = Date.now();
    const initial = f.direction === "in" ? 0 : f.start;
    let busy = false;
    const tick = () => {
      if (busy) return;
      busy = true;
      void this.serial(id, async () => {
        if (this.fades.get(id) !== timer) return;
        const ratio = Math.min(1, (Date.now() - start) / (f.seconds * 1000));
        const out = await this.store.transaction(id, async (tx) => {
          const snap = await this.store.read(id, tx);
          if (snap.state.current?.id !== f.track) return;
          const next = transition(snap.state, {
            type: "volume",
            value: Math.round(initial + (f.target - initial) * ratio),
          });
          const rev = await this.store.persist(tx, id, next);
          return {
            state: snap.state,
            next,
            settings: snap.settings,
            revision: rev ?? snap.revision + 1,
          };
        });
        if (!out || ratio >= 1) this.cancelFade(id);
        if (out) {
          this.cacheSnapshot(id, {
            state: out.next,
            settings: out.settings,
            revision: out.revision,
          });
          await this.apply(id, out.next, out.state);
        }
      })
        .catch((e) => {
          this.cancelFade(id);
          this.hooks.log("fade", e);
        })
        .finally(() => {
          busy = false;
        });
    };
    const timer = setInterval(tick, 500);
    timer.unref();
    this.fades.set(id, timer);
    tick();
  }

  private async operator(
    id: string,
    actor: Actor,
    cmd: string,
    a: Args,
    req?: string,
  ): Promise<Result> {
    await this.store.transaction(id, async (tx) => {
      await this.store.receipt(tx, req);
      await tx.auditLog.create({
        data: { guildId: id, actorId: actor.id, operation: cmd },
      });
    });
    if (cmd === "dev maintenance") {
      await this.cache.put(
        "maintenance",
        flag(a, "enabled") ? "1" : "0",
        86400,
      );
      return { message: "Maintenance state updated (expires in 24 hours)." };
    }
    if (cmd === "dev shutdown") {
      if (!flag(a, "confirm")) throw new PublicError("Confirm shutdown first.");
      setTimeout(() => this.hooks.shutdown(), 1500).unref();
      return { message: "Worker shutdown scheduled." };
    }
    if (cmd === "dev reload") {
      await this.restore();
      return { message: "Restored active player configurations." };
    }
    if (cmd === "dev cache") {
      return {
        message:
          "Redis " +
          (await this.cache.client.ping()) +
          " · " +
          (await this.cache.client.dbSize()) +
          " keys in configured database.",
      };
    }
    if (cmd === "dev drain") {
      if (!this.audio.drain)
        throw new PublicError("Node draining is unavailable.");
      const name = str(a, "node", 64);
      if (!this.nodes().some((x) => x.name === name))
        throw new PublicError("Unknown node.");
      try {
        await this.audio.drain(name, flag(a, "enabled"));
      } catch {
        throw new PublicError("Drain requires another healthy node.");
      }
      return { message: "Node drain setting saved for this worker." };
    }
    if (cmd === "dev nodes") {
      return {
        message:
          this.nodes()
            .map(
              (n) =>
                n.name +
                " · " +
                (n.circuitOpen
                  ? "circuit-open"
                  : n.online
                    ? n.draining
                      ? "draining"
                      : "online"
                    : "offline") +
                " · " +
                n.players +
                " players · " +
                (n.latencyMs ?? 0) +
                " ms",
            )
            .join("\n") || "No audio nodes configured.",
      };
    }
    if (cmd === "dev health" || cmd === "dev metrics") {
      await this.store.db.$queryRaw`SELECT 1`;
      return {
        message:
          "Database connected · Redis " +
          (await this.cache.client.ping()) +
          " · pending " +
          this.pending +
          " · recovery backlog " +
          this.dirty.size +
          " · RSS " +
          Math.round(process.memoryUsage().rss / 1048576) +
          " MiB",
      };
    }
    throw new PublicError("Unknown operator command.");
  }

  async close() {
    this.closed = true;
    for (const id of [...this.activeImports.keys()]) this.cancelImport(id);
    clearInterval(this.retryTimer);
    for (const id of this.fades.keys()) this.cancelFade(id);
    for (const id of this.crossfadeActive.keys()) this.cancelCrossfade(id);
    await Promise.allSettled([...this.lanes.values()]);
    this.snapshots.clear();
    this.panels.clear();
    this.warnings.clear();
    this.sourceFailovers.clear();
    this.manualStopAt.clear();
    this.noticeThrottle.clear();
    this.changes.removeAllListeners();
  }
}
