import {
  ChannelType,
  PermissionFlagsBits as P,
  type Client,
  type GuildMember,
} from "discord.js";
import {
  PublicError,
  type Actor,
  type Args,
  type Platform,
  type Result,
} from "../../packages/core/contracts.js";
import { commandPaths } from "./commands.js";
import { duration } from "./panel.js";

export interface BotConfig {
  applicationId: string;
  ownerIds: string[];
  defaultLanguage?: string;
  prefix?: string;
  prefixMode?: boolean;
  developmentGuildId?: string;
  supportUrl?: string;
  onError?: (scope: string, error: unknown) => void;
}

export function memberActor(member: GuildMember): Actor {
  const voice = member.voice.channel;
  return {
    id: member.id,
    voiceChannelId: voice?.id ?? null,
    roles: [...member.roles.cache.keys()],
    admin: member.permissions.has(P.Administrator),
    manageGuild: member.permissions.has(P.ManageGuild),
    listeners: voice?.members.filter((m) => !m.user.bot).size ?? 0,
    visibleVoiceIds: member.guild.channels.cache
      .filter(
        (ch) =>
          ch.isVoiceBased() && ch.permissionsFor(member)?.has(P.ViewChannel),
      )
      .map((ch) => ch.id),
  };
}

export function createControl(
  client: Client,
  platform: Platform,
  config: BotConfig,
) {
  async function member(guildId: string, userId: string) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild?.available)
      throw new PublicError("This server is unavailable on this worker.");
    // OAuth sessions can outlive a kick or a role change. Refresh memberships on dashboard entry.
    try {
      return await guild.members.fetch({ user: userId, force: true });
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === 10007
      ) {
        throw new PublicError("Server membership is required.");
      }
      throw error;
    }
  }

  async function actor(guildId: string, userId: string) {
    return memberActor(await member(guildId, userId));
  }

  async function run(
    guildId: string,
    a: Actor,
    command: string,
    args: Args = {},
    requestId?: string,
  ): Promise<Result> {
    const guild = client.guilds.cache.get(guildId);
    if (!guild?.available) throw new PublicError("Server unavailable.");
    if (command.startsWith("dev ") && !config.ownerIds.includes(a.id))
      throw new PublicError("Operator access required.");
    if (
      command === "prefix mode" &&
      args.enabled === true &&
      config.prefixMode === false
    ) {
      throw new PublicError(
        "Text prefix mode is disabled on this worker (set PREFIX_MODE=true and enable Message Content Intent).",
      );
    }
    if (command === "help") {
      return {
        message:
          "Join a voice channel and run /play (or use your server prefix, @mention, or /prefix for no-prefix). Use the voice chat panel for transport, requests and filters.\n\n" +
          commandPaths
            .filter((p) => !p.startsWith("dev "))
            .map((p) => "/" + p)
            .join(" · "),
      };
    }
    if (command === "invite") {
      const perms =
        P.ViewChannel |
        P.Connect |
        P.Speak |
        P.ReadMessageHistory |
        P.SendMessages |
        P.EmbedLinks |
        P.AttachFiles;
      const url = new URL("https://discord.com/oauth2/authorize");
      url.search = new URLSearchParams({
        client_id: config.applicationId,
        scope: "bot applications.commands",
        permissions: perms.toString(),
        integration_type: "0",
      }).toString();
      return { message: url.href };
    }
    if (command === "ping")
      return {
        message: "Gateway heartbeat · " + Math.max(0, client.ws.ping) + " ms",
      };
    if (command === "uptime")
      return { message: "Gateway uptime · " + duration(client.uptime ?? 0) };
    if (command === "about")
      return {
        message:
          "Rainfall Music · High-availability Discord music platform. Run /help to browse commands, or /privacy view for data controls.",
      };
    if (command === "support") {
      return {
        message:
          config.supportUrl ??
          "Contact your server administrator or bot operator for Rainfall Music support. Use /diagnostics to inspect voice and panel permissions.",
      };
    }
    if (command === "status" || command === "nodeinfo") {
      const nodes = platform.nodes();
      const available = nodes.filter((n) => n.online && !n.draining).length;
      const details = nodes
        .map(
          (n, idx) =>
            "Audio Engine #" +
            (idx + 1) +
            " · " +
            (n.circuitOpen
              ? "recovering"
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
        .join("\n");
      return {
        message:
          "Gateway · " +
          (client.isReady() ? "online" : "connecting") +
          "\nAudio service · " +
          available +
          " of " +
          nodes.length +
          " engines ready" +
          (details ? "\n" + details : ""),
      };
    }
    if (command === "diagnostics") {
      const ch = a.voiceChannelId
        ? guild.channels.cache.get(a.voiceChannelId)
        : null;
      const perms =
        ch?.isVoiceBased() && guild.members.me
          ? ch.permissionsFor(guild.members.me)
          : null;
      return {
        message: [
          "Current voice channel · " + (ch?.name ?? "none"),
          ...Object.entries({
            ViewChannel: P.ViewChannel,
            Connect: P.Connect,
            Speak: P.Speak,
            SendMessages: P.SendMessages,
            ReadMessageHistory: P.ReadMessageHistory,
          }).map(([name, flag]) => (perms?.has(flag) ? "✓ " : "× ") + name),
        ].join("\n"),
      };
    }
    if (command === "stats") {
      const { state } = await platform.read(guildId);
      if (
        state.voiceChannelId &&
        !a.visibleVoiceIds?.includes(state.voiceChannelId)
      )
        throw new PublicError("This player is private.");
      const nodes = platform.nodes();
      return {
        message:
          "Queue · " +
          state.queue.length +
          " tracks\nHistory · " +
          state.history.length +
          " tracks\nStatus · " +
          (state.current ? (state.paused ? "paused" : "playing") : "idle") +
          "\nNodes · " +
          nodes.filter((n) => n.online && !n.draining).length +
          "/" +
          nodes.length +
          " online",
      };
    }
    if (
      [
        "play",
        "playnext",
        "queue add",
        "join",
        "move",
        "radio",
        "playlist play",
        "queue load",
        "queue import",
      ].includes(command)
    ) {
      const ch = a.voiceChannelId
        ? guild.channels.cache.get(a.voiceChannelId)
        : null;
      if (!ch?.isVoiceBased())
        throw new PublicError("Join a voice channel first.");
      const perms = guild.members.me && ch.permissionsFor(guild.members.me);
      if (
        !perms?.has([P.ViewChannel, P.Connect]) ||
        (ch.type !== ChannelType.GuildStageVoice && !perms.has(P.Speak))
      ) {
        throw new PublicError(
          "Grant the bot View Channel, Connect and Speak in your voice channel.",
        );
      }
      if (
        ch.full &&
        guild.members.me?.voice.channelId !== ch.id &&
        !perms.has(P.MoveMembers)
      ) {
        throw new PublicError("This voice channel is full.");
      }
    }
    return platform.execute(guildId, a, command, args, requestId);
  }

  return {
    actor,
    run,
    async execute(
      guildId: string,
      userId: string,
      command: string,
      args: Args = {},
      requestId?: string,
    ) {
      return run(
        guildId,
        await actor(guildId, userId),
        command,
        args,
        requestId,
      );
    },
    async read(guildId: string, userId: string) {
      const [m, snap] = await Promise.all([
        member(guildId, userId),
        platform.read(guildId),
      ]);
      const id = snap.state.voiceChannelId;
      if (id) {
        const ch = m.guild.channels.cache.get(id);
        if (!ch?.isVoiceBased() || !ch.permissionsFor(m)?.has(P.ViewChannel))
          throw new PublicError("This player is private.");
      }
      return snap;
    },
    async access(guildId: string, userId: string) {
      const [m, s] = await Promise.all([
        member(guildId, userId),
        platform.read(guildId),
      ]);
      const a = memberActor(m);
      const canManage =
        a.admin ||
        a.manageGuild ||
        a.roles.some((r) => s.settings.managerRoleIds.includes(r));
      return {
        canDJ:
          canManage || a.roles.some((r) => s.settings.djRoleIds.includes(r)),
        canManage,
        voiceId: a.voiceChannelId,
        inVoice: Boolean(
          a.voiceChannelId && a.voiceChannelId === s.state.voiceChannelId,
        ),
      };
    },
    async guilds(_userId: string, oauthGuildIds: string[]) {
      return oauthGuildIds.flatMap((id) => {
        const guild = client.guilds.cache.get(id);
        return guild?.available
          ? [{ id, name: guild.name, icon: guild.iconURL() }]
          : [];
      });
    },
  };
}
export type Control = ReturnType<typeof createControl>;
