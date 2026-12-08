import { PermissionFlagsBits, type Client } from "discord.js";
import {
  PublicError,
  type Actor,
  type Platform,
} from "../../packages/core/contracts.js";
import {
  PlayerError,
  position,
  queueDuration,
  type Track,
} from "../../packages/engine/state.js";
import { WebError, type DashboardPort, type WebTrack } from "./contracts.js";

const commands = new Set([
  "play",
  "playnext",
  "pause",
  "resume",
  "previous",
  "skip",
  "stop",
  "restart",
  "volume",
  "mute",
  "unmute",
  "seek",
  "loop",
  "autoplay",
  "fairqueue",
  "crossfade",
  "queue move",
  "queue remove",
  "queue shuffle",
  "queue clear",
  "queue deduplicate",
  "queue reverse",
  "queue sort",
  "queue undo",
  "queue jump",
  "queue export",
  "favorite",
  "unfavorite",
  "favorites",
  "history",
  "listeningstats",
  "topartists",
  "toptracks",
  "profile",
  "lyrics",
  "playlist list",
  "playlist create",
  "playlist delete",
  "playlist view",
  "playlist play",
  "playlist add",
  "playlist remove",
  "playlist move",
  "playlist shuffle",
  "playlist rename",
  "playlist privacy",
  "playlist share",
  "playlist export",
  "filter set",
  "filter reset",
  "filter list",
  "equalizer",
  "pitch",
  "speed",
  "rate",
  "normalize",
  "setup volume",
  "setup dj",
  "setup language",
  "setup limits",
  "setup permissions",
  "setup autoplay",
  "setup threshold",
  "setup 247",
  "setup announce",
  "setup cooldown",
  "setup idle",
  "setup explicit",
  "setup filters",
  "setup sources",
  "setup advanced",
  "prefix view",
  "prefix set",
  "prefix mode",
  "prefix reset",
  "prefix noprefix",
  "status",
  "nodeinfo",
  "dev nodes",
  "dev health",
  "dev metrics",
  "dev cache",
  "dev reload",
  "dev drain",
  "dev maintenance",
  "privacy optout",
  "privacy optin",
  "privacy export",
  "privacy delete",
  "privacy language",
]);

const artworkHosts = new Set([
  "i.ytimg.com",
  "i1.sndcdn.com",
  "i.scdn.co",
  "cdn.discordapp.com",
  "f4.bcbits.com",
  "static-cdn.jtvnw.net",
]);

function project(track: Track): WebTrack {
  let artwork: string | null = null;
  if (track.artwork && URL.canParse(track.artwork)) {
    const url = new URL(track.artwork);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.search &&
      artworkHosts.has(url.hostname)
    ) {
      artwork = url.href;
    }
  }
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    source: track.source,
    durationMs: track.durationMs,
    live: track.isStream,
    artwork,
  };
}

function publicRows(data: unknown) {
  if (!Array.isArray(data)) return undefined;
  const keys = [
    "title",
    "artist",
    "name",
    "public",
    "count",
    "durationMs",
    "plays",
    "listenedMs",
    "playedAt",
    "date",
    "favorites",
    "playlists",
    "online",
    "players",
    "latencyMs",
    "region",
  ];
  return data.slice(0, 100).flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const row: Record<string, string | number | boolean> = {};
    for (const key of keys) {
      const value: unknown = (entry as Record<string, unknown>)[key];
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      )
        row[key] = value;
    }
    return Object.keys(row).length ? [row] : [];
  });
}

export function dashboardPort(
  platform: Platform,
  gateway: { actor(guildId: string, userId: string): Promise<Actor> },
  client: Client,
  ownerIds: readonly string[],
): DashboardPort {
  async function context(userId: string, guildId: string) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild?.available)
      throw new WebError(403, "This server is unavailable.");
    const actor = await gateway.actor(guildId, userId).catch(() => {
      throw new WebError(403, "Your server membership could not be verified.");
    });
    const snapshot = await platform.read(guildId);
    const channel = snapshot.state.voiceChannelId
      ? guild.channels.cache.get(snapshot.state.voiceChannelId)
      : null;
    if (
      snapshot.state.voiceChannelId &&
      (!channel ||
        !channel.permissionsFor(userId)?.has(PermissionFlagsBits.ViewChannel))
    ) {
      throw new WebError(403, "You need access to the active voice channel.");
    }
    return { actor, snapshot, channel };
  }

  return {
    async guilds(_userId, ids) {
      return ids
        .flatMap((id) => {
          const guild = client.guilds.cache.get(id);
          return guild?.available ? [{ id, name: guild.name }] : [];
        })
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    async view(userId, guildId, offset) {
      const { actor, snapshot, channel } = await context(userId, guildId);
      const { state, settings, revision } = snapshot;
      const now = Date.now();
      const queueOffset = Math.min(
        offset,
        Math.floor(Math.max(0, state.queue.length - 1) / 50) * 50,
      );
      const canManage =
        actor.admin ||
        actor.manageGuild ||
        ownerIds.includes(userId) ||
        actor.roles.some((role) => settings.managerRoleIds.includes(role));
      const { totalMs } = queueDuration(state.queue);
      return {
        revision,
        current: state.current && project(state.current),
        queue: state.queue.slice(queueOffset, queueOffset + 50).map(project),
        queueOffset,
        queueSize: state.queue.length,
        queueDurationMs: totalMs,
        history: state.history.slice(0, 10).map(project),
        positionMs: position(state, now),
        sampledAt: now,
        speed:
          (state.tuning.speed ??
            (state.filters.includes("nightcore")
              ? 1.18
              : state.filters.includes("vaporwave")
                ? 0.85
                : 1)) * (state.tuning.rate ?? 1),
        paused: state.paused,
        volume: state.muted ? 0 : state.volume,
        muted: state.muted,
        loop: state.loop,
        autoplay: state.autoplay,
        fair: state.fair,
        crossfadeSeconds:
          state.crossfadeSeconds ?? settings.crossfadeSeconds ?? 0,
        filters: state.filters,
        tuning: {
          pitch: state.tuning.pitch,
          speed: state.tuning.speed,
          rate: state.tuning.rate,
        },
        voice: channel?.name ?? null,
        inVoice:
          !!actor.voiceChannelId &&
          (!state.voiceChannelId ||
            state.voiceChannelId === actor.voiceChannelId),
        canManage,
        operator: ownerIds.includes(userId),
        settings: {
          volume: settings.defaultVolume,
          maxVolume: settings.maxVolume,
          maxQueue: settings.maxQueue,
          language: settings.language,
          djRoles: canManage ? settings.djRoleIds : [],
          autoplay: settings.autoplay,
          allowExplicit: settings.allowExplicit,
          announce: settings.announce,
          stay247: settings.stay247,
          djOnly: settings.djOnly,
          fair: settings.fair,
          cooldownSeconds: settings.cooldownSeconds,
          idleSeconds: settings.idleSeconds,
          votePercent: settings.votePercent,
          crossfadeSeconds: settings.crossfadeSeconds,
          defaultLoop: settings.defaultLoop,
          searchSources: settings.searchSources,
          prefix: settings.prefix,
          prefixMode: settings.prefixMode,
          noPrefixCount: settings.noPrefixUserIds.length,
          noPrefixUsers: canManage ? settings.noPrefixUserIds : [],
        },
      };
    },
    async execute(userId, guildId, action, requestId) {
      if (!commands.has(action.command))
        throw new WebError(400, "Unknown dashboard control.");
      const { actor } = await context(userId, guildId);
      try {
        const result = await platform.execute(
          guildId,
          actor,
          action.command,
          action.args,
          requestId,
        );
        return {
          message: result.message,
          rows: publicRows(result.data),
          ...(action.command.endsWith(" export")
            ? { download: result.data }
            : {}),
        };
      } catch (error) {
        if (error instanceof PublicError || error instanceof PlayerError)
          throw new WebError(400, error.message);
        throw error;
      }
    },
    subscribe(guildId, listener) {
      return platform.subscribe((id) => {
        if (id === guildId) listener();
      });
    },
  };
}
