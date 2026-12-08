import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import {
  ChannelType,
  Collection,
  MessageFlags,
  PermissionFlagsBits as P,
  type Client,
  type Interaction,
} from "discord.js";
import {
  createDiscordClient,
  createGateway,
  parsePrefixCommand,
} from "../apps/bot/index.js";
import { createControl } from "../apps/bot/control.js";
import { createInteractions } from "../apps/bot/interactions.js";
import { Panels } from "../apps/bot/panels.js";
import { dashboardPort } from "../apps/api/adapter.js";
import { initialState, type Track } from "../packages/engine/state.js";
import { defaults } from "../packages/core/settings.js";
import {
  PublicError,
  type Platform,
  type Snapshot,
} from "../packages/core/contracts.js";

const guildId = "601234567890123456";
const voiceId = "701234567890123456";
const voiceId2 = "701234567890123457";
const userId = "801234567890123456";
const track: Track = {
  id: "t1",
  encoded: "enc1",
  title: "Night Drive",
  artist: "Synthwave",
  source: "soundcloud",
  durationMs: 180000,
  isStream: false,
  seekable: true,
  requestedBy: userId,
  artwork: "https://i1.sndcdn.com/artworks-test.jpg",
};

function makeBotFixture() {
  let listener: ((g: string) => void) | undefined;
  let snap: Snapshot = {
    state: {
      ...initialState(70, 100),
      current: track,
      voiceChannelId: voiceId,
      queue: [track],
      history: [track],
    },
    settings: { ...defaults, announce: true, crossfadeSeconds: 2 },
    revision: 5,
  };
  let panelRef = { channelId: voiceId, messageId: "9001" };
  const sentMessages: unknown[] = [];

  const makeChannel = (id: string, isVoice = true) => ({
    id,
    name: isVoice ? "Voice Lounge" : "fallback",
    type: isVoice ? ChannelType.GuildVoice : ChannelType.GuildText,
    guildId,
    full: false,
    isDMBased: () => false,
    isTextBased: () => true,
    isSendable: () => true,
    isVoiceBased: () => isVoice,
    members: new Collection([[userId, { user: { bot: false } }]]),
    permissionsFor: () => ({ has: () => true }),
    messages: {
      fetch: vi.fn(async (msgId: string) => ({
        id: msgId,
        author: { id: "bot1" },
        pinned: false,
        edit: vi.fn(async () => {}),
        delete: vi.fn(async () => {}),
      })),
    },
    send: vi.fn(async (p: unknown) => {
      sentMessages.push(p);
      return {
        id: "9002",
        author: { id: "bot1" },
        pinned: false,
        edit: vi.fn(async () => {}),
        delete: vi.fn(async () => {}),
      };
    }),
  });

  const vc = makeChannel(voiceId, true);
  const vc2 = makeChannel(voiceId2, true);
  const stage = {
    ...makeChannel("701234567890123499", true),
    type: ChannelType.GuildStageVoice,
  };
  const member = {
    id: userId,
    voice: { channel: vc, channelId: voiceId },
    roles: { cache: new Collection() },
    permissions: { has: () => true },
    guild: null as unknown,
  };
  const guild = {
    id: guildId,
    name: "Test Guild",
    available: true,
    preferredLocale: "en-US",
    iconURL: () => null,
    members: {
      me: { voice: { channelId: voiceId } },
      fetch: vi.fn(async () => member),
    },
    channels: {
      cache: new Collection([
        [voiceId, vc],
        [voiceId2, vc2],
        [stage.id, stage],
      ]),
    },
  };
  member.guild = guild;

  const client = Object.assign(new EventEmitter(), {
    user: { id: "bot1" },
    ws: { ping: 24 },
    uptime: 65000,
    isReady: () => true,
    guilds: { cache: new Collection([[guildId, guild]]) },
  });

  const platform: Platform = {
    read: vi.fn(async () => snap),
    execute: vi.fn(async (_g, _a, cmd) => {
      if (cmd === "search")
        return {
          message: "1. Night Drive — Synthwave",
          data: [
            {
              title: "Night Drive",
              artist: "Synthwave",
              url: "https://soundcloud.com/a/b",
            },
          ],
        };
      if (cmd === "queue export")
        return { message: "Queue export.", data: [track] };
      return { message: "Executed " + cmd };
    }),
    getPanel: vi.fn(async () => panelRef),
    setPanel: vi.fn(async (_g, ref) => {
      if (ref) panelRef = ref;
    }),
    activeGuilds: vi.fn(async () => [guildId]),
    subscribe: vi.fn((fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    }),
    nodes: vi.fn(() => [
      {
        name: "primary",
        online: true,
        players: 1,
        latencyMs: 5,
        draining: false,
        region: "us",
      },
    ]),
    voiceGone: vi.fn(async () => {}),
    voiceMoved: vi.fn(async () => {}),
    removeGuild: vi.fn(async () => {}),
    userLocale: vi.fn(async () => null),
  };

  return {
    client,
    platform,
    guild,
    vc,
    vc2,
    stage,
    member,
    sentMessages,
    emitChange: () => listener?.(guildId),
    setSnap: (next: Snapshot) => {
      snap = next;
    },
  };
}

describe("Discord Gateway, Prefix Commands, Interactions, and Utility Controls", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates a Discord client with explicit intents and handles utility commands", async () => {
    const rawClient = createDiscordClient("!");
    expect(rawClient.options.allowedMentions).toEqual({ parse: [] });
    await rawClient.destroy();

    const f = makeBotFixture();
    const control = createControl(f.client as unknown as Client, f.platform, {
      applicationId: "123456789012345678",
      ownerIds: ["999999999999999999"],
      supportUrl: "https://support.example.org",
    });
    const actor = await control.actor(guildId, userId);
    expect((await control.run(guildId, actor, "help")).message).toContain(
      "/play",
    );
    expect((await control.run(guildId, actor, "invite")).message).toContain(
      "oauth2/authorize",
    );
    expect((await control.run(guildId, actor, "ping")).message).toContain(
      "24 ms",
    );
    expect((await control.run(guildId, actor, "uptime")).message).toContain(
      "1:05",
    );
    expect((await control.run(guildId, actor, "about")).message).toContain(
      "Rainfall Music",
    );
    expect((await control.run(guildId, actor, "support")).message).toBe(
      "https://support.example.org",
    );
    const nodeReply = (await control.run(guildId, actor, "nodeinfo")).message;
    expect(nodeReply).toContain("Audio Engine #1");
    expect(nodeReply).not.toContain("primary");
    expect(
      (await control.run(guildId, actor, "diagnostics")).message,
    ).toContain("Voice Lounge");
    expect((await control.run(guildId, actor, "stats")).message).toContain(
      "1 tracks",
    );
    expect(
      (await control.guilds(userId, [guildId, "000"])).map((g) => g.id),
    ).toEqual([guildId]);
    expect((await control.access(guildId, userId)).canManage).toBe(true);
    await expect(control.run(guildId, actor, "dev health")).rejects.toThrow(
      /Operator/,
    );
  });

  it("handles voice lifecycle, bulk deletes, announcements, and prefix commands in createGateway", async () => {
    const f = makeBotFixture();
    const gw = createGateway(f.client as unknown as Client, f.platform, {
      applicationId: "123456789012345678",
      ownerIds: [],
      prefix: "!",
    });
    gw.start();
    await vi.advanceTimersByTimeAsync(10);

    // Emit change triggers track announcement in VC chat
    f.emitChange();
    await vi.advanceTimersByTimeAsync(10);
    expect(
      f.sentMessages.some((m) =>
        String((m as { content?: string }).content).includes("Night Drive"),
      ),
    ).toBe(true);

    // Prefix commands
    const reply = vi.fn(async () => {});
    f.client.emit("messageCreate", {
      inGuild: () => true,
      author: { bot: false },
      content: "!p Midnight",
      guildId,
      channelId: voiceId,
      id: "m1",
      member: f.member,
      reply,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(f.platform.execute).toHaveBeenCalledWith(
      guildId,
      expect.anything(),
      "play",
      { query: "Midnight" },
      "m1",
    );
    expect(reply).toHaveBeenCalled();

    // Voice disconnect clears VC session immediately without waiting 15s
    f.guild.members.me.voice.channelId = null as unknown as string;
    f.client.emit(
      "voiceStateUpdate",
      { guild: f.guild, id: "bot1", channelId: voiceId },
      { guild: f.guild, id: "bot1", channelId: null },
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(f.platform.voiceGone).toHaveBeenCalledWith(guildId, voiceId);

    // Bot moved between voice channels + stage suppress request to speak
    const setRequestToSpeak = vi.fn(async () => {});
    f.client.emit(
      "voiceStateUpdate",
      { guild: f.guild, id: "bot1", channelId: voiceId },
      {
        guild: f.guild,
        id: "bot1",
        channelId: f.stage.id,
        suppress: true,
        channel: f.stage,
        setRequestToSpeak,
      },
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(f.platform.voiceMoved).toHaveBeenCalledWith(
      guildId,
      voiceId,
      f.stage.id,
    );
    expect(setRequestToSpeak).toHaveBeenCalledWith(true);

    // Channel delete & guild delete & bulk message delete
    f.client.emit(
      "messageDeleteBulk",
      new Collection([["9001", { id: "9001" }]]),
      f.vc,
    );
    f.client.emit("channelDelete", f.vc);
    f.client.emit("guildDelete", f.guild);
    await vi.advanceTimersByTimeAsync(10);
    expect(f.platform.removeGuild).toHaveBeenCalledWith(guildId);

    gw.stop();
  });

  it("handles slash commands, attachments, select menus, modals, filters, pagination, and autocomplete", async () => {
    const f = makeBotFixture();
    const control = createControl(f.client as unknown as Client, f.platform, {
      applicationId: "1",
      ownerIds: [],
    });
    const panels = new Panels(
      f.client as unknown as Client,
      f.platform,
      vi.fn(),
    );
    const interactions = createInteractions(control, f.platform, panels, {
      applicationId: "1",
      ownerIds: [],
      defaultLanguage: "en",
    });

    const makeBase = () => ({
      id: "int-" + Math.random(),
      guildId,
      guild: f.guild,
      locale: "en",
      user: { id: userId },
      member: f.member,
      deferred: false,
      replied: false,
      inCachedGuild: () => true,
      isAutocomplete: () => false,
      isChatInputCommand: () => false,
      isButton: () => false,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      deferReply: vi.fn(async function (this: { deferred: boolean }) {
        this.deferred = true;
      }),
      editReply: vi.fn(async () => ({})),
      reply: vi.fn(async () => ({})),
      showModal: vi.fn(async () => {}),
    });

    // 1. /search -> returns select menu, then pick: selection triggers /play
    const searchInt = {
      ...makeBase(),
      commandName: "search",
      options: {
        getSubcommand: () => null,
        data: [{ name: "query", value: "Night Drive" }],
      },
      isChatInputCommand: () => true,
    };
    await interactions.handle(searchInt as unknown as Interaction);
    const searchPayload = (
      searchInt.editReply.mock.calls[0] as unknown[]
    )[0] as {
      components: { toJSON: () => { components: { custom_id: string }[] } }[];
    };
    const pickCustomId =
      searchPayload.components[0]!.toJSON().components[0]!.custom_id;

    const pickInt = {
      ...makeBase(),
      customId: pickCustomId,
      values: ["0"],
      isStringSelectMenu: () => true,
    };
    await interactions.handle(pickInt as unknown as Interaction);
    expect(f.platform.execute).toHaveBeenCalledWith(
      guildId,
      expect.anything(),
      "play",
      { query: "https://soundcloud.com/a/b" },
      pickInt.id,
    );

    // 2. Autocomplete for filter preset and recent search
    const respond = vi.fn(async () => {});
    await interactions.handle({
      isAutocomplete: () => true,
      commandName: "filter",
      guildId,
      user: { id: userId },
      options: { getFocused: () => ({ name: "preset", value: "norm" }) },
      respond,
    } as unknown as Interaction);
    expect(respond).toHaveBeenCalledWith([
      { name: "normalize", value: "normalize" },
    ]);

    // 3. Panel button -> modal open & modal submit for seek
    const seekBtn = {
      ...makeBase(),
      customId: "mix:5:seek",
      message: { id: "9001" },
      isButton: () => true,
    };
    await interactions.handle(seekBtn as unknown as Interaction);
    expect(seekBtn.showModal).toHaveBeenCalled();

    const seekSubmit = {
      ...makeBase(),
      customId: "mix:5:seek:9001",
      fields: { getTextInputValue: () => "30" },
      isModalSubmit: () => true,
    };
    await interactions.handle(seekSubmit as unknown as Interaction);
    expect(f.platform.execute).toHaveBeenCalledWith(
      guildId,
      expect.anything(),
      "seek",
      { seconds: 30, expectedRevision: 5 },
      seekSubmit.id,
    );

    // 4. Panel tools select -> filters menu -> apply filter
    const filtersBtn = {
      ...makeBase(),
      customId: "mix:5:tools",
      values: ["filters"],
      message: { id: "9001" },
      isStringSelectMenu: () => true,
    };
    await interactions.handle(filtersBtn as unknown as Interaction);
    expect(filtersBtn.editReply).toHaveBeenCalled();

    // 5. Export attachment & invalid attachment checks
    const exportInt = {
      ...makeBase(),
      commandName: "queue",
      options: { getSubcommand: () => "export", data: [{ options: [] }] },
      isChatInputCommand: () => true,
    };
    await interactions.handle(exportInt as unknown as Interaction);
    expect((exportInt.editReply.mock.calls[0] as unknown[])[0]).toMatchObject({
      files: expect.any(Array),
    });

    // 6. Attachment play + missing query validation + queue pagination + filter apply
    const attachInt = {
      ...makeBase(),
      commandName: "play",
      options: {
        getSubcommand: () => null,
        data: [{ name: "attachment" }],
        getAttachment: () => ({
          name: "song.mp3",
          size: 1024,
          url: "https://cdn.discordapp.com/attachments/1/2/song.mp3",
        }),
      },
      isChatInputCommand: () => true,
    };
    await interactions.handle(attachInt as unknown as Interaction);
    expect(f.platform.execute).toHaveBeenCalledWith(
      guildId,
      expect.anything(),
      "play",
      { query: "https://cdn.discordapp.com/attachments/1/2/song.mp3" },
      attachInt.id,
    );

    const badAttachInt = {
      ...makeBase(),
      commandName: "play",
      options: {
        getSubcommand: () => null,
        data: [{ name: "attachment" }],
        getAttachment: () => ({
          name: "malware.exe",
          size: 1024,
          url: "https://cdn.discordapp.com/attachments/1/2/malware.exe",
        }),
      },
      isChatInputCommand: () => true,
    };
    await interactions.handle(badAttachInt as unknown as Interaction);
    expect(badAttachInt.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("MP3") }),
    );

    const pageInt = {
      ...makeBase(),
      customId: "pages:5:1",
      isButton: () => true,
    };
    await interactions.handle(pageInt as unknown as Interaction);
    expect(f.platform.execute).toHaveBeenCalledWith(
      guildId,
      expect.anything(),
      "queue view",
      { page: 1 },
      pageInt.id,
    );

    const applyFilterInt = {
      ...makeBase(),
      customId: "mix:5:filterapply:9001",
      values: ["bassboost", "8d"],
      isStringSelectMenu: () => true,
    };
    await interactions.handle(applyFilterInt as unknown as Interaction);
    expect(f.platform.execute).toHaveBeenCalledWith(
      guildId,
      expect.anything(),
      "filter set",
      { preset: "bassboost,8d", expectedRevision: 5 },
      applyFilterInt.id,
    );

    // 7. Error path sends localized PublicError cleanly
    (f.platform.execute as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new PublicError("A DJ role is required for this control."),
    );
    const deniedInt = {
      ...makeBase(),
      locale: "es",
      commandName: "pause",
      options: { getSubcommand: () => null, data: [] },
      isChatInputCommand: () => true,
    };
    await interactions.handle(deniedInt as unknown as Interaction);
    expect(deniedInt.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("permiso") }),
    );

    // 7. DM / uncached guild rejected safely
    const dmInt = {
      ...makeBase(),
      inCachedGuild: () => false,
      isChatInputCommand: () => true,
    };
    await interactions.handle(dmInt as unknown as Interaction);
    expect(dmInt.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral }),
    );

    panels.stop();
    interactions.stop();
  });

  it("bridges DashboardPort view, permissions, artwork allowlist, and command allowlist", async () => {
    const f = makeBotFixture();
    const control = createControl(f.client as unknown as Client, f.platform, {
      applicationId: "1",
      ownerIds: [userId],
    });
    const port = dashboardPort(
      f.platform,
      control,
      f.client as unknown as Client,
      [userId],
    );

    const view = await port.view(userId, guildId, 0);
    expect(view.queueDurationMs).toBe(180000);
    expect(view.crossfadeSeconds).toBe(2);
    expect(view.current?.artwork).toBe(
      "https://i1.sndcdn.com/artworks-test.jpg",
    );
    expect(view.operator).toBe(true);
    expect(view.settings.prefix).toBe("!");
    expect(view.settings.prefixMode).toBe(true);
    expect(view.settings.noPrefixCount).toBe(0);
    expect(
      await port.execute(
        userId,
        guildId,
        { command: "prefix set", args: { value: "?" } },
        "req-prefix",
      ),
    ).toEqual({ message: "Executed prefix set", rows: undefined });
    expect(await port.guilds(userId, [guildId])).toEqual([
      { id: guildId, name: "Test Guild" },
    ]);

    const onSub = vi.fn();
    const unsub = port.subscribe(guildId, onSub);
    f.emitChange();
    expect(onSub).toHaveBeenCalledOnce();
    unsub();

    (f.platform.execute as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      message: "Top",
      data: [{ title: "A", artist: "B", plays: 3 }],
    });
    expect(
      await port.execute(
        userId,
        guildId,
        { command: "toptracks", args: {} },
        "req-rows",
      ),
    ).toEqual({
      message: "Top",
      rows: [{ title: "A", artist: "B", plays: 3 }],
    });

    expect(
      await port.execute(
        userId,
        guildId,
        { command: "pause", args: {} },
        "req1",
      ),
    ).toEqual({ message: "Executed pause", rows: undefined });
    await expect(
      port.execute(
        userId,
        guildId,
        { command: "invalid cmd", args: {} },
        "req2",
      ),
    ).rejects.toThrow(/Unknown dashboard/);

    // Verify P.ViewChannel check blocks private voice rooms from dashboard users without access
    f.vc.permissionsFor = () => ({ has: () => false });
    await expect(port.view(userId, guildId, 0)).rejects.toThrow(/access/);
    expect(P.ViewChannel).toBeDefined();
  });

  it("parses prefix, mention, and safe per-member no-prefix text commands and rejects casual chat", async () => {
    const botId = "999888777666555444";
    expect(
      parsePrefixCommand("!p Midnight Drive", { prefix: "!", botId }),
    ).toEqual({
      command: "play",
      args: { query: "Midnight Drive" },
      trigger: "prefix",
    });
    expect(
      parsePrefixCommand(`<@${botId}> vol 45`, { prefix: "!", botId }),
    ).toEqual({
      command: "volume",
      args: { value: "45" },
      trigger: "mention",
    });
    expect(parsePrefixCommand("!prefix set ?", { prefix: "!", botId })).toEqual(
      {
        command: "prefix set",
        args: { value: "?" },
        trigger: "prefix",
      },
    );
    expect(
      parsePrefixCommand("!noprefix add <@!801234567890123456>", {
        prefix: "!",
        botId,
      }),
    ).toEqual({
      command: "prefix noprefix",
      args: { action: "add", member: "801234567890123456" },
      trigger: "prefix",
    });

    // No-prefix mode matches unambiguous commands and avoids normal conversation false positives
    expect(
      parsePrefixCommand("p Starlight", {
        prefix: "?",
        botId,
        allowNoPrefix: true,
      }),
    ).toEqual({
      command: "play",
      args: { query: "Starlight" },
      trigger: "noprefix",
    });
    expect(
      parsePrefixCommand("skip", { prefix: "?", botId, allowNoPrefix: true }),
    ).toEqual({
      command: "skip",
      args: {},
      trigger: "noprefix",
    });
    expect(
      parsePrefixCommand("seek 1:30", {
        prefix: "?",
        botId,
        allowNoPrefix: true,
      }),
    ).toEqual({
      command: "seek",
      args: { seconds: 90 },
      trigger: "noprefix",
    });
    expect(
      parsePrefixCommand("q 2", { prefix: "?", botId, allowNoPrefix: true }),
    ).toEqual({
      command: "queue view",
      args: { page: 2 },
      trigger: "noprefix",
    });
    expect(
      parsePrefixCommand("noprefix toggle", {
        prefix: "?",
        botId,
        allowNoPrefix: true,
      }),
    ).toEqual({
      command: "prefix noprefix",
      args: { action: "toggle" },
      trigger: "noprefix",
    });
    for (const casual of [
      "stop talking",
      "help me with this",
      "skip this message please",
      "vol is broken today",
      "queue is too long",
      "prefix is weird",
      "noprefix for everyone",
      "p",
    ]) {
      expect(
        parsePrefixCommand(casual, { prefix: "?", botId, allowNoPrefix: true }),
      ).toBeNull();
    }

    // Live gateway handles custom server prefix, per-member no-prefix, prefixMode toggle, and non-VC replies
    const f = makeBotFixture();
    const gw = createGateway(f.client as unknown as Client, f.platform, {
      applicationId: "123456789012345678",
      ownerIds: [],
      prefixMode: true,
    });
    gw.start();
    await vi.advanceTimersByTimeAsync(10);

    // Non-VC !prefix view replies directly rather than hiding behind voice chat notice
    const viewReply = vi.fn(async () => {});
    f.client.emit("messageCreate", {
      inGuild: () => true,
      author: { bot: false, id: userId },
      content: "!prefix view",
      guildId,
      channelId: "text-lobby-1",
      id: "m-view",
      member: f.member,
      reply: viewReply,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(f.platform.execute).toHaveBeenCalledWith(
      guildId,
      expect.anything(),
      "prefix view",
      {},
      "m-view",
    );
    expect(viewReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: "Executed prefix view" }),
    );

    // Enable per-member no-prefix & custom prefix '?' -> emitChange invalidates prefix cache
    f.setSnap({
      ...(await f.platform.read(guildId)),
      settings: {
        ...defaults,
        prefix: "?",
        prefixMode: true,
        noPrefixUserIds: [userId],
      },
    });
    f.emitChange();
    await vi.advanceTimersByTimeAsync(10);

    // Custom prefix '?' works for any member; old '!' does not
    const oldPrefixReply = vi.fn(async () => {});
    f.client.emit("messageCreate", {
      inGuild: () => true,
      author: { bot: false, id: "900000000000000001" },
      content: "!skip",
      guildId,
      channelId: voiceId,
      id: "m-old",
      member: { ...f.member, id: "900000000000000001" },
      reply: oldPrefixReply,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(oldPrefixReply).not.toHaveBeenCalled();

    // Non-noprefix member typing without prefix is ignored
    const otherNoPrefixReply = vi.fn(async () => {});
    f.client.emit("messageCreate", {
      inGuild: () => true,
      author: { bot: false, id: "900000000000000001" },
      content: "p Midnight",
      guildId,
      channelId: voiceId,
      id: "m-other-np",
      member: { ...f.member, id: "900000000000000001" },
      reply: otherNoPrefixReply,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(otherNoPrefixReply).not.toHaveBeenCalled();

    // Enabled member typing without prefix executes command
    const memberNoPrefixReply = vi.fn(async () => {});
    f.client.emit("messageCreate", {
      inGuild: () => true,
      author: { bot: false, id: userId },
      content: "p Midnight",
      guildId,
      channelId: voiceId,
      id: "m-member-np",
      member: f.member,
      reply: memberNoPrefixReply,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(f.platform.execute).toHaveBeenCalledWith(
      guildId,
      expect.anything(),
      "play",
      { query: "Midnight" },
      "m-member-np",
    );
    expect(memberNoPrefixReply).toHaveBeenCalled();

    // When guild prefixMode is disabled, neither prefixed nor no-prefix messages run
    f.setSnap({
      ...(await f.platform.read(guildId)),
      settings: {
        ...defaults,
        prefix: "?",
        prefixMode: false,
        noPrefixUserIds: [userId],
      },
    });
    f.emitChange();
    await vi.advanceTimersByTimeAsync(10);
    const disabledReply = vi.fn(async () => {});
    f.client.emit("messageCreate", {
      inGuild: () => true,
      author: { bot: false, id: userId },
      content: "?skip",
      guildId,
      channelId: voiceId,
      id: "m-disabled",
      member: f.member,
      reply: disabledReply,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(disabledReply).not.toHaveBeenCalled();
    gw.stop();

    // Worker with prefixMode=false rejects enabling prefix mode
    const noIntentControl = createControl(
      f.client as unknown as Client,
      f.platform,
      { applicationId: "123456789012345678", ownerIds: [], prefixMode: false },
    );
    await expect(
      noIntentControl.run(
        guildId,
        await noIntentControl.actor(guildId, userId),
        "prefix mode",
        {
          enabled: true,
        },
      ),
    ).rejects.toThrow(/Message Content Intent/);
  });

  it("moves the voice panel to the bottom only after bot command replies while ignoring casual member chat and bot messages", async () => {
    const f = makeBotFixture();
    const gw = createGateway(f.client as unknown as Client, f.platform, {
      applicationId: "123456789012345678",
      ownerIds: [],
      prefixMode: true,
    });
    gw.start();
    try {
      f.emitChange();
      await vi.advanceTimersByTimeAsync(20);
      expect(f.vc.send).toHaveBeenCalledTimes(1);

      // Bot messages in the panel channel must never trigger a repost loop.
      f.client.emit("messageCreate", {
        inGuild: () => true,
        author: { bot: true, id: "bot-user" },
        content: "panel or announcement",
        guildId,
        channelId: voiceId,
        id: "m-bot",
      });
      await vi.advanceTimersByTimeAsync(2500);
      expect(f.vc.send).toHaveBeenCalledTimes(1);

      // Human casual chat in the voice channel must NOT move the panel.
      f.client.emit("messageCreate", {
        inGuild: () => true,
        author: { bot: false, id: userId },
        content: "hello everyone",
        guildId,
        channelId: voiceId,
        id: "m-chat",
        member: f.member,
      });
      await vi.advanceTimersByTimeAsync(2500);
      expect(f.vc.send).toHaveBeenCalledTimes(1);

      // Prefix command reply lands before the panel moves below it.
      const cmdReply = vi.fn(async () => {});
      f.client.emit("messageCreate", {
        inGuild: () => true,
        author: { bot: false, id: userId },
        content: "!np",
        guildId,
        channelId: voiceId,
        id: "m-cmd",
        member: f.member,
        reply: cmdReply,
      });
      await vi.advanceTimersByTimeAsync(2500);
      expect(cmdReply).toHaveBeenCalledOnce();
      expect(f.vc.send).toHaveBeenCalledTimes(2);
      const replyOrder = cmdReply.mock.invocationCallOrder[0]!;
      const secondSendOrder = f.vc.send.mock.invocationCallOrder[1]!;
      expect(secondSendOrder).toBeGreaterThan(replyOrder);
    } finally {
      gw.stop();
    }
  });
});
