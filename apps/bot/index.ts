import { randomBytes } from "node:crypto";
import {
  Client,
  Events,
  GatewayIntentBits as I,
  Partials,
  PermissionFlagsBits as P,
  type DMChannel,
  type Guild,
  type GuildBasedChannel,
  type GuildTextBasedChannel,
  type Interaction,
  type Message,
  type PartialMessage,
  type ReadonlyCollection,
  type Snowflake,
  type VoiceState,
} from "discord.js";
import {
  PublicError,
  type Args,
  type Platform,
} from "../../packages/core/contracts.js";
import { PlayerError } from "../../packages/engine/state.js";
import { createControl, memberActor, type BotConfig } from "./control.js";
import { createInteractions } from "./interactions.js";
import { Panels } from "./panels.js";
import {
  downloadPlaylistAttachment,
  isAudioAttachmentName,
  playlistAttachmentFormat,
} from "./attachments.js";

export { commandData, commandPaths, registerCommands } from "./commands.js";
export type { BotConfig } from "./control.js";

export interface ParsedPrefixCommand {
  command: string;
  args: Args;
  trigger: "prefix" | "mention" | "noprefix";
}

function parseBoolWord(word?: string): boolean | undefined {
  const w = word?.toLowerCase();
  if (!w) return undefined;
  if (["on", "true", "enable", "enabled", "yes", "1"].includes(w)) return true;
  if (["off", "false", "disable", "disabled", "no", "0"].includes(w))
    return false;
  return undefined;
}

function extractMemberId(token?: string): string | undefined {
  if (!token) return undefined;
  const m = token.match(/^(?:<@!?(\d{16,22})>|(\d{16,22}))$/);
  return m?.[1] ?? m?.[2];
}

function parseDurationSeconds(token: string): number {
  if (!token) return NaN;
  if (/^\d+(?:\.\d+)?$/.test(token)) return Number(token);
  const m = token.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (!m) return NaN;
  const mins = Number(m[2]);
  const secs = Number(m[3]);
  if (mins >= 60 || secs >= 60) return NaN;
  return Number(m[1] ?? 0) * 3600 + mins * 60 + secs;
}

const zeroArgTextCommands: Record<string, string> = {
  s: "skip",
  skip: "skip",
  pause: "pause",
  resume: "resume",
  stop: "stop",
  prev: "previous",
  previous: "previous",
  restart: "restart",
  replay: "replay",
  mute: "mute",
  unmute: "unmute",
  join: "join",
  dc: "leave",
  leave: "leave",
  np: "nowplaying",
  nowplaying: "nowplaying",
  shuffle: "queue shuffle",
  clear: "queue clear",
  voteskip: "voteskip",
  settings: "settings",
  filters: "filter list",
  help: "help",
  ping: "ping",
  stats: "stats",
  uptime: "uptime",
};

const queryTextCommands: Record<string, string> = {
  p: "play",
  play: "play",
  pn: "playnext",
  playnext: "playnext",
  search: "search",
  radio: "radio",
};

const publicReplyCommands = new Set([
  "help",
  "ping",
  "uptime",
  "about",
  "support",
  "stats",
  "settings",
  "filter list",
  "prefix view",
  "prefix set",
  "prefix mode",
  "prefix reset",
  "prefix noprefix",
  "spotify status",
  "spotify disconnect",
]);

function parseNoPrefixWords(
  words: string[],
  strict: boolean,
): { command: string; args: Args } | null {
  if (!words.length)
    return { command: "prefix noprefix", args: { action: "status" } };
  const first = words[0]!.toLowerCase();
  const actionMap: Record<string, string> = {
    add: "add",
    on: "add",
    enable: "add",
    remove: "remove",
    off: "remove",
    disable: "remove",
    rm: "remove",
    del: "remove",
    delete: "remove",
    toggle: "toggle",
    status: "status",
    list: "list",
    clear: "clear",
  };
  const directMember = extractMemberId(words[0]);
  if (directMember) {
    if (strict && words.length > 1) return null;
    return {
      command: "prefix noprefix",
      args: { action: "toggle", member: directMember },
    };
  }
  const action = actionMap[first];
  if (!action) {
    return strict
      ? null
      : { command: "prefix noprefix", args: { action: words[0]! } };
  }
  if (action === "list" || action === "clear") {
    if (strict && words.length > 1) return null;
    return { command: "prefix noprefix", args: { action } };
  }
  if (words.length > 2 && strict) return null;
  if (!words[1]) return { command: "prefix noprefix", args: { action } };
  const member = extractMemberId(words[1]);
  if (!member) {
    return strict
      ? null
      : { command: "prefix noprefix", args: { action, member: words[1]! } };
  }
  return { command: "prefix noprefix", args: { action, member } };
}

function parseQueueWords(
  words: string[],
  rest: string,
  strict: boolean,
): { command: string; args: Args } | null {
  if (!rest) return { command: "queue view", args: {} };
  if (/^\d{1,5}$/.test(rest))
    return { command: "queue view", args: { page: Number(rest) } };
  const sub = words[0]!.toLowerCase();
  if (["clear", "shuffle", "reverse", "deduplicate", "undo"].includes(sub)) {
    if (strict && words.length > 1) return null;
    return { command: "queue " + sub, args: {} };
  }
  if (sub === "history") {
    if (strict && (words.length > 2 || (words[1] && !/^\d+$/.test(words[1]))))
      return null;
    return {
      command: "queue history",
      args:
        words[1] && /^\d+$/.test(words[1]) ? { page: Number(words[1]) } : {},
    };
  }
  if (sub === "view") {
    return {
      command: "queue view",
      args:
        words[1] && /^\d+$/.test(words[1])
          ? { page: Number(words[1]) }
          : words.length > 1
            ? { query: words.slice(1).join(" ") }
            : {},
    };
  }
  if (sub === "add") {
    const query = words.slice(1).join(" ").trim();
    if (!query && strict) return null;
    return { command: "queue add", args: { query } };
  }
  if (sub === "remove" || sub === "rm") {
    if (words.length < 2 || !/^\d+$/.test(words[1]!))
      return strict ? null : { command: "queue remove", args: { index: NaN } };
    if (strict && (words.length > 3 || (words[2] && !/^\d+$/.test(words[2]))))
      return null;
    return {
      command: "queue remove",
      args: {
        index: Number(words[1]),
        ...(words[2] && /^\d+$/.test(words[2])
          ? { end: Number(words[2]) }
          : {}),
      },
    };
  }
  if (sub === "jump" || sub === "skipto") {
    if (words.length !== 2 || !/^\d+$/.test(words[1]!))
      return strict ? null : { command: "queue jump", args: { index: NaN } };
    return { command: "queue jump", args: { index: Number(words[1]) } };
  }
  if (sub === "move" || sub === "swap") {
    if (
      words.length !== 3 ||
      !/^\d+$/.test(words[1]!) ||
      !/^\d+$/.test(words[2]!)
    )
      return strict
        ? null
        : { command: "queue " + sub, args: { from: NaN, to: NaN } };
    return {
      command: "queue " + sub,
      args: { from: Number(words[1]), to: Number(words[2]) },
    };
  }
  return strict ? null : { command: "queue view", args: { query: rest } };
}

function parsePrefixGroupWords(
  words: string[],
  rest: string,
  strict: boolean,
): { command: string; args: Args } | null {
  if (!rest) return { command: "prefix view", args: {} };
  const sub = words[0]!.toLowerCase();
  if (sub === "view" || sub === "status" || sub === "help") {
    if (strict && words.length > 1) return null;
    return { command: "prefix view", args: {} };
  }
  if (sub === "reset") {
    if (strict && words.length > 1) return null;
    return { command: "prefix reset", args: {} };
  }
  if (sub === "set") {
    if (strict && words.length !== 2) return null;
    return { command: "prefix set", args: { value: words.slice(1).join(" ") } };
  }
  if (sub === "mode") {
    const enabled = parseBoolWord(words[1]);
    if (strict && (words.length !== 2 || enabled === undefined)) return null;
    return {
      command: "prefix mode",
      args: enabled === undefined ? {} : { enabled },
    };
  }
  if (sub === "noprefix" || sub === "np") {
    return parseNoPrefixWords(words.slice(1), strict);
  }
  if (!strict && words.length === 1 && !/^[a-z]+$/i.test(words[0]!)) {
    return { command: "prefix set", args: { value: words[0]! } };
  }
  return null;
}

export function parsePrefixCommand(
  content: string,
  options: {
    prefix: string;
    botId?: string;
    allowNoPrefix?: boolean;
    attachmentUrl?: string;
  },
): ParsedPrefixCommand | null {
  const text = content.trim();
  if (!text) return null;

  let trigger: ParsedPrefixCommand["trigger"] | null = null;
  let body = "";
  if (options.prefix && text.startsWith(options.prefix)) {
    trigger = "prefix";
    body = text.slice(options.prefix.length).trim();
  } else if (options.botId) {
    const mentionMatch = text.match(/^<@!?(\d{16,22})>(?:\s+([\s\S]*))?$/);
    if (mentionMatch?.[1] === options.botId) {
      trigger = "mention";
      body = (mentionMatch[2] ?? "").trim();
    }
  }
  if (!trigger && options.allowNoPrefix) {
    trigger = "noprefix";
    body = text;
  }
  if (!trigger || !body) return null;

  const firstSpace = body.search(/\s/);
  const rawName = (
    firstSpace === -1 ? body : body.slice(0, firstSpace)
  ).toLowerCase();
  const rest = firstSpace === -1 ? "" : body.slice(firstSpace).trim();
  const words = rest ? rest.split(/\s+/) : [];
  const strict = trigger === "noprefix";

  if (rawName === "prefix") {
    const parsed = parsePrefixGroupWords(words, rest, strict);
    return parsed ? { ...parsed, trigger } : null;
  }
  if (rawName === "noprefix") {
    const parsed = parseNoPrefixWords(words, strict);
    return parsed ? { ...parsed, trigger } : null;
  }
  if (rawName === "setprefix") {
    if (strict && words.length !== 1) return null;
    return { command: "prefix set", args: { value: rest }, trigger };
  }
  if (rawName === "q" || rawName === "queue") {
    const parsed = parseQueueWords(words, rest, strict);
    return parsed ? { ...parsed, trigger } : null;
  }
  if (rawName === "spotify") {
    const sub = words[0]?.toLowerCase() ?? "status";
    if (sub === "status") {
      if (strict && words.length > 1) return null;
      return { command: "spotify status", args: {}, trigger };
    }
    if (sub === "disconnect" || sub === "unlink") {
      if (strict && words.length > 1) return null;
      return { command: "spotify disconnect", args: {}, trigger };
    }
    return null;
  }
  if (rawName === "import") {
    if (!rest && options.attachmentUrl) return null;
    if (strict && !rest) return null;
    return { command: "queue import", args: { urls: rest }, trigger };
  }
  const zeroArg = zeroArgTextCommands[rawName];
  if (zeroArg) {
    if (strict && rest !== "") return null;
    return { command: zeroArg, args: {}, trigger };
  }
  const queryCmd = queryTextCommands[rawName];
  if (queryCmd) {
    if (queryCmd === "play" && !rest && options.attachmentUrl) {
      return {
        command: "play",
        args: { query: options.attachmentUrl },
        trigger,
      };
    }
    if (strict && !rest) return null;
    return { command: queryCmd, args: { query: rest }, trigger };
  }
  if (rawName === "vol" || rawName === "volume") {
    if (strict && (words.length !== 1 || !/^\d{1,3}$/.test(words[0]!)))
      return null;
    return { command: "volume", args: { value: rest }, trigger };
  }
  if (rawName === "loop") {
    const mode = rest.toLowerCase();
    if (
      strict &&
      rest !== "" &&
      (words.length !== 1 || !["off", "track", "queue"].includes(mode))
    )
      return null;
    return { command: "loop", args: { mode: mode || "track" }, trigger };
  }
  if (rawName === "seek" || rawName === "forward" || rawName === "rewind") {
    const seconds = parseDurationSeconds(rest);
    if (strict && (words.length !== 1 || !Number.isFinite(seconds)))
      return null;
    return { command: rawName, args: { seconds }, trigger };
  }
  if (rawName === "autoplay") {
    const enabled = parseBoolWord(words[0]);
    if (strict && (words.length !== 1 || enabled === undefined)) return null;
    return {
      command: "autoplay",
      args: enabled === undefined ? {} : { enabled },
      trigger,
    };
  }
  if (rawName === "lyrics") {
    if (
      strict &&
      rest !== "" &&
      (words.length !== 1 || !/^\d+$/.test(words[0]!))
    )
      return null;
    return {
      command: "lyrics",
      args: /^\d+$/.test(rest) ? { page: Number(rest) } : {},
      trigger,
    };
  }
  return null;
}

export function createDiscordClient(
  prefix?: string | boolean,
  shards?: number[],
  shardCount?: number,
) {
  return new Client({
    intents: [
      I.Guilds,
      I.GuildVoiceStates,
      I.GuildMessages,
      ...(prefix ? [I.MessageContent] : []),
    ],
    partials: [Partials.Message, Partials.Channel],
    allowedMentions: { parse: [] },
    ...(shards !== undefined ? { shards } : {}),
    ...(shardCount !== undefined ? { shardCount } : {}),
    sweepers: { messages: { interval: 600, lifetime: 900 } },
  });
}

export function createGateway(
  client: Client,
  platform: Platform,
  config: BotConfig,
) {
  const log =
    config.onError ?? ((scope: string, e: unknown) => console.error(scope, e));
  const panels = new Panels(client, platform, log);
  const control = createControl(client, platform, config);
  const interactions = createInteractions(control, platform, panels, config);
  const voiceTimers = new Map<string, NodeJS.Timeout>();
  const observedTracks = new Map<string, string | null>();
  const prefixCache = new Map<
    string,
    {
      prefix: string;
      prefixMode: boolean;
      noPrefix: Set<string>;
      expires: number;
    }
  >();
  let unsubscribe: (() => void) | undefined;
  let stopped = false;

  async function guildPrefixSettings(guildId: string) {
    const now = Date.now();
    const cached = prefixCache.get(guildId);
    if (cached && cached.expires > now) return cached;
    const snap = await platform.read(guildId);
    const entry = {
      prefix: snap.settings.prefix || config.prefix || "!",
      prefixMode: snap.settings.prefixMode ?? true,
      noPrefix: new Set(snap.settings.noPrefixUserIds ?? []),
      expires: now + 15000,
    };
    prefixCache.delete(guildId);
    prefixCache.set(guildId, entry);
    if (prefixCache.size > 5000)
      prefixCache.delete(prefixCache.keys().next().value!);
    return entry;
  }

  function supervise(scope: string, task: Promise<unknown>) {
    void task.catch((e) => log(scope, e));
  }

  async function announce(guildId: string) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild?.available) return;
    const snapshot = await platform.read(guildId);
    const key = snapshot.state.current?.id ?? null;
    if (observedTracks.get(guildId) === key) return;
    observedTracks.set(guildId, key);
    if (!key && !snapshot.state.voiceChannelId) observedTracks.delete(guildId);
    if (!key || !snapshot.settings.announce || !snapshot.state.voiceChannelId)
      return;
    const ch = guild.channels.cache.get(snapshot.state.voiceChannelId);
    if (
      ch?.isTextBased() &&
      ch.isSendable() &&
      guild.members.me &&
      ch.permissionsFor(guild.members.me)?.has([P.ViewChannel, P.SendMessages])
    ) {
      const title = snapshot.state
        .current!.title.replace(/[\r\n]/g, " ")
        .slice(0, 180);
      await ch.send({ content: "♪ " + title, allowedMentions: { parse: [] } });
    }
  }

  function changed(id: string) {
    prefixCache.delete(id);
    panels.schedule(id);
    supervise("discord.announce", announce(id));
  }
  function onInteraction(i: Interaction) {
    supervise("discord.response", interactions.handle(i));
  }
  function onDelete(m: Message | PartialMessage) {
    if (m.guildId) supervise("panel.delete", panels.deleted(m.guildId, m.id));
  }
  function onBulkDelete(
    messages: ReadonlyCollection<Snowflake, Message | PartialMessage>,
    channel: GuildTextBasedChannel,
  ) {
    for (const id of messages.keys())
      supervise("panel.delete", panels.deleted(channel.guildId, id));
  }
  function clearVoiceTimer(id: string) {
    const t = voiceTimers.get(id);
    if (t) clearTimeout(t);
    voiceTimers.delete(id);
  }
  function onVoice(old: VoiceState, next: VoiceState) {
    const id = next.guild.id;
    const botId = client.user?.id;
    // Ignore voice churn in unrelated channels and attribute moves only to the bot's actual session.
    const botChannel = next.guild.members.me?.voice.channelId;
    if (
      next.id !== botId &&
      (!botChannel ||
        (old.channelId !== botChannel && next.channelId !== botChannel))
    )
      return;
    if (next.id === botId) {
      clearVoiceTimer(id);
      if (old.channelId && !next.channelId) {
        const lost = old.channelId;
        if (next.guild.available && !next.guild.members.me?.voice.channelId) {
          supervise("voice.disconnected", platform.voiceGone(id, lost));
        } else {
          const timer = setTimeout(() => {
            voiceTimers.delete(id);
            if (
              next.guild.available &&
              !next.guild.members.me?.voice.channelId
            ) {
              supervise("voice.disconnected", platform.voiceGone(id, lost));
            }
          }, 1500);
          timer.unref();
          voiceTimers.set(id, timer);
        }
      }
      if (
        old.channelId &&
        next.channelId &&
        next.channelId !== old.channelId &&
        platform.voiceMoved
      ) {
        supervise(
          "voice.moved",
          platform.voiceMoved(id, old.channelId, next.channelId),
        );
      }
      if (
        next.channel?.type === 13 &&
        next.suppress &&
        next.channelId !== old.channelId
      ) {
        const me = next.guild.members.me;
        if (me && next.channel.permissionsFor(me).has(P.RequestToSpeak))
          supervise("voice.stage", next.setRequestToSpeak(true));
      }
    }
    panels.schedule(id);
  }
  function onChannelDelete(channel: GuildBasedChannel | DMChannel) {
    if (channel.isDMBased()) return;
    supervise(
      "voice.channel.deleted",
      (async () => {
        if (channel.isVoiceBased())
          await platform.voiceGone(channel.guildId, channel.id);
        panels.schedule(channel.guildId);
      })(),
    );
  }
  function onGuildDelete(guild: Guild) {
    if (!guild.available) return;
    clearVoiceTimer(guild.id);
    prefixCache.delete(guild.id);
    panels.forget(guild.id);
    observedTracks.delete(guild.id);
    supervise("guild.remove", platform.removeGuild(guild.id));
  }
  async function restore() {
    for (const id of await platform.activeGuilds())
      if (client.guilds.cache.has(id)) panels.schedule(id);
  }
  function onReady() {
    supervise("panel.restore", restore());
  }

  async function prefix(m: Message) {
    if (!m.inGuild() || m.author.bot || m.webhookId) return;
    let botReplied = false;
    const runPrefix = async () => {
      if (config.prefixMode === false || !m.member) return;
      const cfg = await guildPrefixSettings(m.guildId);
      if (!cfg.prefixMode) return;
      const file = m.attachments?.first();
      const validAttachmentUrl =
        file &&
        file.size <= 24 * 1024 * 1024 &&
        isAudioAttachmentName(file.name)
          ? file.url
          : undefined;
      const playlistFile =
        file && playlistAttachmentFormat(file.name) ? file : undefined;
      const trimmed = m.content.trim();
      const afterPrefix =
        cfg.prefix && trimmed.startsWith(cfg.prefix)
          ? trimmed.slice(cfg.prefix.length).trim()
          : "";
      if (/^spotify\s+(?:connect|link)\b/i.test(afterPrefix)) {
        botReplied = true;
        await m.reply({
          content:
            "Run the private `/spotify connect` slash command to link your Spotify account safely.",
          allowedMentions: { parse: [], repliedUser: false },
        });
        return;
      }
      let parsed: ParsedPrefixCommand | null = null;
      if (
        playlistFile &&
        trimmed.startsWith(cfg.prefix) &&
        /^(?:p(?:lay)?|import)$/i.test(afterPrefix)
      ) {
        try {
          const downloaded = await downloadPlaylistAttachment(playlistFile);
          parsed = {
            command: "queue import",
            args: { urls: downloaded.content, format: downloaded.format },
            trigger: "prefix",
          };
        } catch (e) {
          const msg =
            e instanceof PublicError
              ? e.message
              : "Unable to read the attached playlist file.";
          botReplied = true;
          await m.reply({
            content: msg,
            allowedMentions: { parse: [], repliedUser: false },
          });
          return;
        }
      } else {
        parsed = parsePrefixCommand(m.content, {
          prefix: cfg.prefix,
          botId: client.user?.id,
          allowNoPrefix: cfg.noPrefix.has(m.author.id ?? m.member.id),
          attachmentUrl: validAttachmentUrl,
        });
      }
      if (
        parsed &&
        (parsed.command === "play" || parsed.command === "queue import") &&
        !String(parsed.args.query ?? parsed.args.urls ?? "").trim()
      ) {
        parsed = null;
      }
      if (!parsed) {
        if (
          file &&
          !validAttachmentUrl &&
          !playlistFile &&
          trimmed.startsWith(cfg.prefix) &&
          /^(?:p(?:lay)?|import)$/i.test(afterPrefix)
        ) {
          botReplied = true;
          await m.reply({
            content:
              "Attach an MP3/WAV/FLAC/OGG/AAC/M4A file (up to 24 MiB) or a .csv/.txt playlist export (up to 256 KiB).",
            allowedMentions: { parse: [], repliedUser: false },
          });
        }
        return;
      }
      botReplied = true;
      try {
        if (
          parsed.command === "prefix noprefix" &&
          typeof parsed.args.member === "string" &&
          ["add", "toggle"].includes(String(parsed.args.action ?? ""))
        ) {
          const mentioned =
            m.mentions?.users?.get(parsed.args.member) ??
            client.users?.cache?.get(parsed.args.member);
          if (mentioned?.bot)
            throw new PublicError("Bots cannot be granted no-prefix mode.");
        }
        const result = await control.run(
          m.guildId,
          memberActor(m.member),
          parsed.command,
          parsed.args,
          m.id,
        );
        if (
          parsed.command.startsWith("prefix ") ||
          parsed.command.startsWith("setup ")
        ) {
          prefixCache.delete(m.guildId);
        }
        const inVoiceChat = m.channelId === m.member.voice.channelId;
        await m.reply({
          content:
            inVoiceChat || publicReplyCommands.has(parsed.command)
              ? result.message.slice(0, 1900)
              : "Request received. Open your voice channel chat or use /nowplaying for details.",
          allowedMentions: { parse: [], repliedUser: false },
        });
      } catch (e) {
        const userVisible =
          e instanceof PublicError || e instanceof PlayerError;
        let ref: string | undefined;
        if (!userVisible) {
          ref = randomBytes(4).toString("hex");
          log("discord.prefix#" + ref, e);
        }
        await m.reply({
          content: userVisible
            ? e.message.slice(0, 1800)
            : "Playback request failed." + (ref ? " (ref: " + ref + ")" : ""),
          allowedMentions: { parse: [], repliedUser: false },
        });
      }
    };
    try {
      await runPrefix();
    } finally {
      if (botReplied && panels.tracksChannel(m.guildId, m.channelId))
        panels.repost(m.guildId, 350);
    }
  }

  function onMessage(m: Message) {
    supervise("discord.prefix.reply", prefix(m));
  }
  function onChannelUpdate(
    _old: unknown,
    ch: GuildBasedChannel | { isDMBased(): boolean },
  ) {
    if (
      "guildId" in ch &&
      client.guilds.cache.get(ch.guildId)?.members.me?.voice.channelId
    )
      panels.schedule(ch.guildId);
  }

  return {
    actor: control.actor,
    control,
    refresh: (id: string) => panels.refresh(id),
    start() {
      if (unsubscribe || stopped) return;
      unsubscribe = platform.subscribe(changed);
      client.on(Events.InteractionCreate, onInteraction);
      client.on(Events.MessageDelete, onDelete);
      client.on(Events.MessageBulkDelete, onBulkDelete);
      client.on(Events.VoiceStateUpdate, onVoice);
      client.on(Events.ChannelDelete, onChannelDelete);
      client.on(Events.ChannelUpdate, onChannelUpdate);
      client.on(Events.GuildDelete, onGuildDelete);
      client.on(Events.ClientReady, onReady);
      if (config.prefixMode !== false)
        client.on(Events.MessageCreate, onMessage);
      if (client.isReady()) onReady();
    },
    stop() {
      stopped = true;
      unsubscribe?.();
      unsubscribe = undefined;
      client.off(Events.InteractionCreate, onInteraction);
      client.off(Events.MessageDelete, onDelete);
      client.off(Events.MessageBulkDelete, onBulkDelete);
      client.off(Events.VoiceStateUpdate, onVoice);
      client.off(Events.ChannelDelete, onChannelDelete);
      client.off(Events.ChannelUpdate, onChannelUpdate);
      client.off(Events.GuildDelete, onGuildDelete);
      client.off(Events.ClientReady, onReady);
      client.off(Events.MessageCreate, onMessage);
      for (const timer of voiceTimers.values()) clearTimeout(timer);
      voiceTimers.clear();
      observedTracks.clear();
      prefixCache.clear();
      interactions.stop();
      panels.stop();
    },
  };
}
