import { performance } from "node:perf_hooks";
import type { Client } from "discord.js";
import {
  Shoukaku,
  Connectors,
  Constants,
  type Node,
  type NodeOption,
  type Player,
  type UpdatePlayerOptions,
  type Track as BackendTrack,
} from "shoukaku";
import { audioFilters } from "./filters.js";
import { MediaStore, type MediaOptions } from "./media.js";
import { MusicBrainz } from "./catalog.js";
import {
  BoundedRest,
  Resolver,
  type ProgressiveSearchResult,
  type SearchSource,
} from "./providers.js";
import {
  SpotifyClient,
  type SpotifyOptions,
  type SpotifyTokenCache,
} from "./spotify.js";
import { SoundCloudClient } from "./soundcloud.js";
import {
  position,
  recommend as chooseRecommendation,
  type PlayerState,
  type Track,
} from "./state.js";

export interface AudioNode extends NodeOption {
  region?: string;
  priority?: number;
}
export interface AudioOptions {
  nodes: AudioNode[];
  searchSources?: SearchSource[];
  allowHttpSource?: boolean;
  media?: MediaOptions;
  musicBrainzContact?: string;
  cache?: SpotifyTokenCache;
  spotify?: SpotifyOptions;
  onEnd(
    guildId: string,
    trackId: string,
    reason: "finished" | "failed",
    detail?: string,
  ): void | Promise<void>;
  onError(error: Error, guildId?: string): void;
  onPosition?(
    guildId: string,
    positionMs: number,
    trackId: string,
  ): void | Promise<void>;
  onReady?(): void | Promise<void>;
  onCache?(hit: boolean): void;
  onReconnect?(kind: "node" | "voice", detail: string): void;
}

type CircuitState = {
  failures: number;
  openUntil: number;
  lastFailureAt: number;
};

export class AudioGateway {
  readonly spotify: SpotifyClient;
  readonly soundcloud: SoundCloudClient;
  private readonly backend: Shoukaku;
  private readonly resolver: Resolver;
  private readonly configured: Map<string, AudioNode>;
  private readonly draining = new Set<string>();
  private readonly incompatible = new Set<string>();
  private readonly restClients = new Map<string, BoundedRest>();
  private readonly circuits = new Map<string, CircuitState>();
  private readonly probes = new Map<string, number>();
  private readonly retry = new Map<string, { count: number; at: number }>();
  private readonly applied = new Map<string, PlayerState>();
  private readonly playErrors = new Map<
    string,
    { trackId?: string; message: string }
  >();
  private readonly retriedTracks = new Set<string>();
  private readonly failingOver = new Set<string>();
  private readonly serial = new Map<string, Promise<void>>();
  private readonly timer: ReturnType<typeof setInterval>;
  private closing = false;
  constructor(
    private readonly client: Client,
    private readonly options: AudioOptions,
  ) {
    this.configured = new Map(options.nodes.map((n) => [n.name, n]));
    if (
      !this.configured.size ||
      this.configured.size !== options.nodes.length
    ) {
      throw new Error("Provide unique audio node names.");
    }
    this.backend = new Shoukaku(
      new Connectors.DiscordJS(client),
      options.nodes,
      {
        resume: true,
        resumeTimeout: 30,
        resumeByLibrary: false,
        moveOnDisconnect: false,
        reconnectTries: 1,
        reconnectInterval: 1,
        restTimeout: 8,
        voiceConnectionTimeout: 12,
        nodeResolver: (nodes, connection) =>
          this.ranked(nodes, connection?.region ?? undefined)[0],
      },
    );
    const sharedCache = options.cache ?? options.spotify?.cache;
    this.spotify = new SpotifyClient(options.spotify ?? {});
    this.soundcloud = new SoundCloudClient({ cache: sharedCache });
    this.resolver = new Resolver(
      () =>
        this.ranked(this.backend.nodes).map((n) => ({
          name: n.name,
          available: n.info!.sourceManagers,
          resolve: (input: string) => this.resolveViaCircuit(n, input),
        })),
      options.searchSources ?? ["soundcloud"],
      options.media ? new MediaStore(options.media) : undefined,
      options.musicBrainzContact
        ? new MusicBrainz(options.musicBrainzContact)
        : undefined,
      options.onCache,
      this.spotify,
      this.soundcloud,
    );
    this.backend.on("ready", (name, resumed) =>
      this.background(this.ready(name, resumed)),
    );
    this.backend.on("close", (name) => {
      const node = this.backend.nodes.get(name);
      if (node) node.info = null;
      this.probes.delete(name);
      this.restClients.delete(name);
      if (!this.closing) this.options.onReconnect?.("node", name);
      const timeout = setTimeout(
        () => this.background(this.recover(name)),
        1500,
      );
      timeout.unref();
    });
    this.backend.on("error", (name, error) => {
      if (!this.closing) {
        this.recordFailure(name);
        const detail =
          error instanceof Error && error.message
            ? ": " + error.message.slice(0, 140)
            : ".";
        this.options.onError(
          new Error(
            "Audio node " + name + " reported a transport error" + detail,
          ),
        );
      }
    });
    this.timer = setInterval(() => this.maintain(), 5000);
    this.timer.unref();
  }
  private background(p: Promise<unknown>, guild?: string): void {
    void p.catch((e: unknown) =>
      this.options.onError(
        e instanceof Error ? e : new Error("Audio operation failed."),
        guild,
      ),
    );
  }
  private isCircuitOpen(name: string, now = Date.now()): boolean {
    const state = this.circuits.get(name);
    return Boolean(state && state.openUntil > now);
  }
  private recordFailure(name: string, now = Date.now()): void {
    const prev = this.circuits.get(name);
    const failures =
      prev && now - prev.lastFailureAt < 30_000 ? prev.failures + 1 : 1;
    const openUntil =
      failures >= 3
        ? now + Math.min(60_000, 15_000 * 2 ** Math.min(2, failures - 3))
        : 0;
    this.circuits.set(name, { failures, openUntil, lastFailureAt: now });
  }
  private recordSuccess(name: string): void {
    this.circuits.delete(name);
  }
  private async resolveViaCircuit(node: Node, input: string) {
    let rest = this.restClients.get(node.name);
    if (!rest) {
      rest = new BoundedRest(node, this.configured.get(node.name)!);
      this.restClients.set(node.name, rest);
    }
    try {
      const res = await rest.resolve(input);
      this.recordSuccess(node.name);
      return res;
    } catch (e) {
      this.recordFailure(node.name);
      throw e;
    }
  }
  private async ready(name: string, resumed: boolean): Promise<void> {
    const n = this.backend.nodes.get(name);
    if (!n || this.closing) return;
    const before = performance.now();
    let info;
    try {
      info = await n.rest.getLavalinkInfo();
    } catch (e) {
      this.recordFailure(name);
      try {
        this.backend.removeNode(name, "Handshake failed");
      } catch {
        // Ignore if already removed
      }
      throw e;
    }
    if (!info || info.version.major !== 4 || info.version.minor < 2) {
      this.incompatible.add(name);
      try {
        this.backend.removeNode(name, "Incompatible Lavalink version");
      } catch {
        // Ignore if already removed
      }
      throw new Error(
        "Audio nodes require a compatible DAVE-capable Lavalink v4.2+ build.",
      );
    }
    if (
      info.sourceManagers.some((x) => x.toLowerCase() === "http") &&
      !this.options.allowHttpSource
    ) {
      this.incompatible.add(name);
      try {
        this.backend.removeNode(name, "Generic HTTP source enabled");
      } catch {
        // Ignore if already removed
      }
      throw new Error(
        "Disable the generic HTTP source on all nodes before enabling playback (or set ALLOW_LAVALINK_HTTP=true for managed/public nodes).",
      );
    }
    n.info = info;
    this.incompatible.delete(name);
    this.recordSuccess(name);
    this.probes.set(name, performance.now() - before);
    this.retry.delete(name);
    for (const [guild, p] of this.backend.players) {
      if (p.node.name === name && !resumed) {
        this.background(
          this.lock(guild, async () => {
            const state = this.applied.get(guild);
            if (!state) return;
            await this.restore(p, n, state);
          }),
          guild,
        );
      } else if (p.node.state !== Constants.State.CONNECTED) {
        this.background(this.recover(p.node.name), guild);
      }
    }
    await this.options.onReady?.();
  }
  private maintain(): void {
    if (this.closing || !this.backend.id) return;
    for (const [name, config] of this.configured) {
      if (this.incompatible.has(name) || this.backend.nodes.has(name)) continue;
      const last = this.retry.get(name);
      if (last && Date.now() < last.at) continue;
      const count = (last?.count ?? 0) + 1;
      this.retry.set(name, {
        count,
        at:
          Date.now() +
          Math.min(60000, 1000 * 2 ** Math.min(6, count)) +
          Math.random() * 1000,
      });
      this.backend.addNode(config);
    }
  }
  private ranked(nodes: Map<string, Node>, region?: string): Node[] {
    const now = Date.now();
    const score = (n: Node) => {
      const conf = this.configured.get(n.name);
      const stats = n.stats;
      return (
        (region && conf?.region && !region.startsWith(conf.region) ? 80 : 0) -
        (conf?.priority ?? 0) * 25 +
        (stats?.playingPlayers ?? 0) +
        (stats?.cpu.lavalinkLoad ?? 0) * 100 +
        (stats
          ? (stats.memory.used / Math.max(stats.memory.reservable, 1)) * 20
          : 0) +
        (this.probes.get(n.name) ?? 0) / 10
      );
    };
    return [...nodes.values()]
      .filter(
        (n) =>
          n.state === Constants.State.CONNECTED &&
          n.info &&
          !this.draining.has(n.name) &&
          !this.isCircuitOpen(n.name, now),
      )
      .sort((a, b) => score(a) - score(b));
  }
  nodes() {
    const now = Date.now();
    return [...this.configured.entries()].map(([name, conf]) => {
      const n = this.backend.nodes.get(name);
      const stats = n?.stats;
      return {
        name,
        ready:
          !!n?.info &&
          n.state === Constants.State.CONNECTED &&
          !this.isCircuitOpen(name, now),
        draining: this.draining.has(name),
        circuitOpen: this.isCircuitOpen(name, now),
        region: conf.region,
        players: stats?.playingPlayers ?? 0,
        latencyMs: Math.round(this.probes.get(name) ?? 0),
        cpuLoad: stats
          ? Number((stats.cpu.lavalinkLoad * 100).toFixed(1))
          : undefined,
        memoryUsedRatio:
          stats && stats.memory.reservable > 0
            ? Number((stats.memory.used / stats.memory.reservable).toFixed(3))
            : undefined,
      };
    });
  }
  async drain(name: string, enabled = true): Promise<void> {
    if (!this.configured.has(name)) throw new Error("Unknown audio node.");
    if (!enabled) {
      this.draining.delete(name);
      return;
    }
    if (!this.ranked(this.backend.nodes).some((n) => n.name !== name)) {
      throw new Error("Bring another node online before draining this one.");
    }
    this.draining.add(name);
    await this.recover(name);
  }
  private async recover(name: string): Promise<void> {
    if (this.closing) return;
    const settled = await Promise.allSettled(
      [...this.backend.players]
        .filter(([, p]) => p.node.name === name)
        .map(([guild]) =>
          this.lock(guild, async () => {
            const player = this.backend.players.get(guild);
            const state = this.applied.get(guild);
            if (
              !player ||
              !state ||
              player.node.name !== name ||
              (player.node.info && !this.draining.has(name))
            )
              return;
            const other = this.ranked(
              this.backend.nodes,
              this.backend.connections.get(guild)?.region ?? undefined,
            ).find((n) => n.name !== name);
            if (!other) return;
            if (player.node.state === Constants.State.CONNECTED)
              await player.destroy().catch(() => {});
            await this.restore(player, other, state);
          }),
        ),
    );
    for (const r of settled) {
      if (r.status === "rejected")
        this.options.onError(
          new Error("A player could not move to the secondary audio node."),
        );
    }
  }
  private async restore(
    p: Player,
    node: Node,
    state: PlayerState,
  ): Promise<void> {
    const connection = this.backend.connections.get(p.guildId);
    if (
      !connection?.serverUpdate ||
      !connection.sessionId ||
      !connection.channelId
    ) {
      throw new Error("Voice session is unavailable for recovery.");
    }
    p.node = node;
    await p.update({
      ...this.full(state),
      voice: {
        token: connection.serverUpdate.token,
        endpoint: connection.serverUpdate.endpoint,
        channelId: connection.channelId,
        sessionId: connection.sessionId,
      },
    });
  }
  search(
    query: string,
    requester: string,
    sources?: string[],
    spotifyUserToken?: string,
    metadataOnly = false,
  ): Promise<Track[]> {
    return this.resolver.search(
      query,
      requester,
      sources,
      spotifyUserToken,
      metadataOnly,
    );
  }
  searchProgressive(
    query: string,
    requester: string,
    opts?: {
      sources?: string[];
      maxPlaylist?: number;
      signal?: AbortSignal;
      spotifyUserToken?: string;
    },
  ): Promise<ProgressiveSearchResult> {
    return this.resolver.searchProgressive(query, requester, opts);
  }
  resolveImportProgressive(
    items: Array<{
      query?: string;
      credit?: {
        title: string;
        artist: string;
        length?: number;
        isrc?: string;
        album?: string;
      };
    }>,
    requester: string,
    opts?: {
      sources?: string[];
      maxPlaylist?: number;
      signal?: AbortSignal;
    },
  ): Promise<ProgressiveSearchResult> {
    return this.resolver.resolveImport(items, requester, opts);
  }
  async recommend(
    s: PlayerState,
    requester: string,
    sources?: string[],
  ): Promise<Track | null> {
    const seed = s.current ?? s.history[0];
    if (!seed) return null;
    const alternate = s.history.find((t) => t.artist !== seed.artist);
    const terms = [seed.artist, ...(alternate ? [alternate.artist] : [])];
    for (const term of terms) {
      const candidate = chooseRecommendation(
        seed,
        await this.search(term, requester, sources),
        s.history,
        s.queue,
      );
      if (candidate) return candidate;
    }
    return null;
  }
  private lock(guild: string, work: () => Promise<void>): Promise<void> {
    const prior = this.serial.get(guild) ?? Promise.resolve();
    const next = prior.then(work, work);
    this.serial.set(guild, next);
    return next.finally(() => {
      if (this.serial.get(guild) === next) this.serial.delete(guild);
    });
  }
  private full(s: PlayerState): UpdatePlayerOptions {
    return {
      track: s.current
        ? { encoded: s.current.encoded, userData: { requestId: s.current.id } }
        : { encoded: null },
      ...(s.current?.seekable && !s.current.isStream
        ? { position: position(s) }
        : {}),
      volume: s.muted ? 0 : s.volume,
      paused: s.paused,
      filters: audioFilters(s),
    };
  }
  private listen(p: Player): void {
    const id = (t: BackendTrack): string | undefined => {
      const userData = (
        t as BackendTrack & { userData?: { requestId?: unknown } }
      ).userData;
      return typeof userData?.requestId === "string"
        ? userData.requestId
        : undefined;
    };
    const end = (
      track: BackendTrack,
      reason: "finished" | "failed",
      allowFailover = false,
    ) => {
      const requestId = id(track);
      if (!requestId) return;
      if (reason === "failed" && this.failingOver.has(requestId)) return;
      const recorded = this.playErrors.get(p.guildId);
      const detail =
        !recorded || (recorded.trackId && recorded.trackId !== requestId)
          ? undefined
          : recorded.message;
      if (
        allowFailover &&
        reason === "failed" &&
        !this.retriedTracks.has(requestId)
      ) {
        const region =
          this.backend.connections.get(p.guildId)?.region ?? undefined;
        const other = this.ranked(this.backend.nodes, region).find(
          (n) => n.name !== p.node?.name,
        );
        const state = this.applied.get(p.guildId);
        if (other && state?.current?.id === requestId) {
          this.retriedTracks.add(requestId);
          this.failingOver.add(requestId);
          if (this.retriedTracks.size > 500) {
            this.retriedTracks.delete(
              this.retriedTracks.values().next().value!,
            );
          }
          this.background(
            this.lock(p.guildId, async () => {
              const liveState = this.applied.get(p.guildId);
              if (!liveState || liveState.current?.id !== requestId) return;
              try {
                if (p.node?.state === Constants.State.CONNECTED) {
                  await p.destroy().catch(() => {});
                }
                await this.restore(p, other, liveState);
              } catch {
                await this.options.onEnd(
                  p.guildId,
                  requestId,
                  "failed",
                  detail,
                );
              }
            }).finally(() => {
              this.failingOver.delete(requestId);
            }),
            p.guildId,
          );
          return;
        }
      }
      this.background(
        Promise.resolve().then(() =>
          this.options.onEnd(p.guildId, requestId, reason, detail),
        ),
        p.guildId,
      );
    };
    p.on("start", () => {
      this.playErrors.delete(p.guildId);
    });
    p.on("end", (e) => {
      if (e.reason === "finished" || e.reason === "loadFailed")
        end(
          e.track,
          e.reason === "finished" ? "finished" : "failed",
          e.reason === "loadFailed",
        );
    });
    p.on("stuck", (e) => {
      const msg = "Track playback stalled on " + (p.node?.name ?? "node") + ".";
      this.playErrors.set(p.guildId, {
        trackId: e?.track ? id(e.track) : undefined,
        message: "Track playback stalled while buffering.",
      });
      this.options.onError(new Error(msg), p.guildId);
      if (e?.track) end(e.track, "failed", true);
    });
    p.on("exception", (e) => {
      const ex = e as (typeof e & { track?: BackendTrack }) | undefined;
      const raw =
        (typeof ex?.exception?.message === "string" &&
          ex.exception.message.trim()) ||
        (typeof ex?.exception?.cause === "string" &&
          ex.exception.cause.trim()) ||
        "Source stream could not be loaded";
      const detail = raw.slice(0, 180);
      this.playErrors.set(p.guildId, {
        trackId: ex?.track ? id(ex.track) : undefined,
        message: detail,
      });
      if (
        p.node?.name &&
        String(ex?.exception?.severity ?? "").toLowerCase() !== "common"
      ) {
        this.recordFailure(p.node.name);
      }
      this.options.onError(
        new Error(
          "Playback failed on " + (p.node?.name ?? "node") + ": " + detail,
        ),
        p.guildId,
      );
    });
    p.on("closed", (e) => {
      if (!this.closing) this.options.onReconnect?.("voice", String(e.code));
      const hint =
        e.code === 4017
          ? ": DAVE encryption requires a compatible Lavalink v4.2+ node"
          : e.reason
            ? ": " + String(e.reason).slice(0, 120)
            : "";
      const msg =
        "Voice connection closed (" +
        e.code +
        hint +
        ") on " +
        (p.node?.name ?? "node") +
        ".";
      this.playErrors.set(p.guildId, {
        message:
          e.code === 4017
            ? "Voice encryption compatibility issue. Please retry."
            : "Voice connection interrupted; reconnecting.",
      });
      this.options.onError(new Error(msg), p.guildId);
    });
    p.on("update", (e) => {
      const state = this.applied.get(p.guildId);
      if (
        !state?.current ||
        !e.state.connected ||
        typeof e.state.position !== "number" ||
        !Number.isFinite(e.state.position)
      )
        return;
      if (this.serial.has(p.guildId) || this.closing) return;
      const updated = {
        ...state,
        positionMs: Math.max(0, e.state.position),
        updatedAt: Date.now(),
      };
      this.applied.set(p.guildId, updated);
      this.background(
        Promise.resolve().then(() =>
          this.options.onPosition?.(
            p.guildId,
            updated.positionMs,
            state.current!.id,
          ),
        ),
        p.guildId,
      );
    });
  }
  sync(
    guild: string,
    state: PlayerState,
    _previous?: PlayerState,
  ): Promise<void> {
    return this.lock(guild, async () => {
      if (this.closing) return;
      if (!state.voiceChannelId) {
        await this.leave(guild);
        return;
      }
      const connection = this.backend.connections.get(guild);
      if (connection && connection.channelId !== state.voiceChannelId)
        await this.leave(guild);
      let p = this.backend.players.get(guild);
      if (!p) {
        const server = this.client.guilds.cache.get(guild);
        if (!server)
          throw new Error("This worker does not own that Discord guild.");
        p = await this.backend.joinVoiceChannel({
          guildId: guild,
          channelId: state.voiceChannelId,
          shardId: server.shardId,
          deaf: true,
          mute: false,
        });
        this.listen(p);
      }
      const old = this.applied.get(guild);
      const changed = old?.current?.id !== state.current?.id;
      const update: UpdatePlayerOptions = {};
      if (!old || changed) Object.assign(update, this.full(state));
      else {
        if (old.paused !== state.paused) update.paused = state.paused;
        if (
          old.seekRevision !== state.seekRevision &&
          !state.current?.isStream
        ) {
          if (state.current?.seekable) update.position = position(state);
          else if (state.current && position(state) === 0)
            update.track = {
              encoded: state.current.encoded,
              userData: { requestId: state.current.id },
            };
        }
        if (old.muted !== state.muted || old.volume !== state.volume)
          update.volume = state.muted ? 0 : state.volume;
        if (
          JSON.stringify(old.filters) !== JSON.stringify(state.filters) ||
          JSON.stringify(old.tuning) !== JSON.stringify(state.tuning)
        ) {
          update.filters = audioFilters(state);
        }
      }
      if (
        update.filters &&
        Object.keys(update.filters).some(
          (key) => !p.node.info?.filters.includes(key),
        )
      ) {
        throw new Error("This node does not support a selected audio effect.");
      }
      if (Object.keys(update).length) {
        try {
          await p.update({ ...update, paused: state.paused });
          this.recordSuccess(p.node.name);
        } catch (e) {
          this.recordFailure(p.node.name);
          throw e;
        }
        if (update.filters) p.filters = update.filters;
      }
      this.applied.set(guild, state);
    });
  }
  disconnect(guild: string): Promise<void> {
    return this.lock(guild, () => this.leave(guild));
  }
  setTransientVolume(guild: string, volume: number): Promise<void> {
    return this.lock(guild, async () => {
      const p = this.backend.players.get(guild);
      if (!p) return;
      const bounded = Math.max(0, Math.min(100, Math.round(volume)));
      await p.setGlobalVolume(bounded);
    });
  }
  private async leave(guild: string): Promise<void> {
    this.applied.delete(guild);
    this.playErrors.delete(guild);
    await this.backend.leaveVoiceChannel(guild);
  }
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.timer);
    await Promise.all(
      [...this.backend.players.keys()].map((g) => this.disconnect(g)),
    );
    for (const n of this.backend.nodes.values()) {
      n.ws?.removeAllListeners("close");
      n.ws?.close();
    }
    this.playErrors.clear();
    this.retriedTracks.clear();
    this.failingOver.clear();
    this.restClients.clear();
    this.circuits.clear();
    this.probes.clear();
    this.retry.clear();
    this.applied.clear();
  }
}
