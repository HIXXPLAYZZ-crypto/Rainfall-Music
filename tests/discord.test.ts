import { describe, expect, it, vi } from "vitest";
import {
  Collection,
  ComponentType as T,
  MessageFlags,
  type Client,
  type Interaction,
} from "discord.js";
import { commandData, commandPaths } from "../apps/bot/commands.js";
import { language, t, publicError } from "../apps/bot/locale.js";
import {
  renderPanel,
  duration,
  progress,
  parsePanelId,
} from "../apps/bot/panel.js";
import { Panels } from "../apps/bot/panels.js";
import { createInteractions, validatePanel } from "../apps/bot/interactions.js";
import { createControl, type Control } from "../apps/bot/control.js";
import {
  type PanelRef,
  type Snapshot,
  type Platform,
} from "../packages/core/contracts.js";
import { initialState, type Track } from "../packages/engine/state.js";
import { defaults } from "../packages/core/settings.js";

const voice = "701234567890123456",
  user = "801234567890123456",
  guildId = "601234567890123456";
const track: Track = {
  id: "r1",
  title: "Midnight @everyone",
  artist: "The *Operators*",
  album: "Session 4",
  source: "soundcloud",
  artwork: "https://example.com/art.png",
  durationMs: 120000,
  isStream: false,
  seekable: true,
  requestedBy: user,
  encoded: "internal",
};
const song = (): Snapshot => ({
  state: {
    ...initialState(70, 100),
    current: track,
    voiceChannelId: voice,
    queue: [track],
  },
  settings: { ...defaults },
  revision: 7,
});
describe("Discord application command payloads", () => {
  it("has unique, valid routes and respects option and group limits", () => {
    expect(new Set(commandData.map((c) => c.name)).size).toBe(
      commandData.length,
    );
    expect(new Set(commandPaths).size).toBe(commandPaths.length);
    expect(commandData.length).toBeLessThanOrEqual(100);
    function checkOptions(
      options: ReadonlyArray<{
        name: string;
        type: number;
        required?: boolean;
        options?: ReadonlyArray<{ name: string; type: number }>;
      }>,
    ) {
      expect(options.length).toBeLessThanOrEqual(25);
      expect(new Set(options.map((o) => o.name)).size).toBe(options.length);
      let optional = false;
      for (const o of options) {
        expect(o.name).toMatch(/^[a-z0-9_-]{1,32}$/);
        if (o.type !== 1 && o.type !== 2) {
          if (!o.required) optional = true;
          else expect(optional).toBe(false);
        }
        if (o.options) checkOptions(o.options);
      }
    }
    for (const c of commandData) {
      expect(c.description.length).toBeLessThanOrEqual(100);
      checkOptions(c.options ?? []);
    }
    expect(commandPaths).toContain("dev drain");
    expect(commandPaths).toContain("privacy language");
    expect(commandPaths).toContain("prefix view");
    expect(commandPaths).toContain("prefix set");
    expect(commandPaths).toContain("prefix mode");
    expect(commandPaths).toContain("prefix reset");
    expect(commandPaths).toContain("prefix noprefix");
  });
  it("supports nine languages, locale fallback and localized permission failures", () => {
    expect(language("pt-BR")).toBe("pt");
    expect(language("it", "ja")).toBe("ja");
    expect(language("xx")).toBe("en");
    for (const locale of ["en", "hi", "es", "fr", "de", "pt", "ja", "ko", "ar"])
      expect(t(locale, "stale").length).toBeGreaterThan(0);
    expect(publicError("Manage Server permission is required.", "hi")).toBe(
      t("hi", "denied"),
    );
  });
});
describe("Components V2 render and freshness", () => {
  it("serializes using Discord's builders and stays within message limits", () => {
    const snapWithQueue = song();
    snapWithQueue.state.queue = [
      { ...track, id: "q1", title: "Next Song" },
      { ...track, id: "q2", title: "Second Song" },
    ];
    const panel = renderPanel(
      snapWithQueue,
      "en",
      {
        fallback: false,
        voice: true,
        importProgress: { total: 10, loaded: 3, skipped: 0, active: true },
      },
      60100,
    );
    expect(panel.flags).toBe(MessageFlags.IsComponentsV2);
    const payload = panel.components[0]!.toJSON(),
      raw = JSON.stringify(payload);
    expect(payload.type).toBe(T.Container);
    expect(raw).toContain("Rainfall Music");
    expect(raw).toContain("Next Song");
    expect(raw).toContain("Importing playlist");
    expect(raw).toContain("1:00");
    expect(raw).toContain("2:00");
    expect(raw).toContain("https://example.com/art.png");
    expect(raw).not.toContain("@everyone");
    expect(raw).not.toContain("internal");
    expect(panel.allowedMentions.parse).toEqual([]);
    const actions = payload.components
      .filter((c) => c.type === T.ActionRow)
      .flatMap((r) => r.components);
    for (const action of actions) {
      if ("custom_id" in action)
        expect(parsePanelId(action.custom_id)?.revision).toBe(7);
    }
  });
  it("disables every action on disconnect and bounds progress", () => {
    const snap = song();
    snap.state.voiceChannelId = null;
    const payload = renderPanel(snap, "ar", {
      fallback: false,
      voice: false,
    }).components[0]!.toJSON();
    for (const r of payload.components) {
      if (r.type === T.ActionRow)
        for (const c of r.components)
          expect("disabled" in c && c.disabled).toBe(true);
    }
    expect(duration(3723000)).toBe("1:02:03");
    expect(progress(50000, 1)).toMatch(/●$/);
  });
  it("checks message identity, revision and voice membership", () => {
    const s = song();
    expect(() => validatePanel("p", "p", 7, s, voice, "en")).not.toThrow();
    for (const [origin, revision, memberVoice] of [
      ["retired", 7, voice],
      ["p", 6, voice],
      ["p", 7, null],
    ] as const)
      expect(() =>
        validatePanel("p", origin, revision, s, memberVoice, "en"),
      ).toThrow();
    expect(parsePanelId("mix:7:remove:12345")).toEqual({
      revision: 7,
      action: "remove",
      origin: "12345",
    });
    expect(parsePanelId("mix:7:remove:wrong")).toBeUndefined();
  });
});
function panelHarness() {
  const s = song();
  let ref: PanelRef | null = null,
    seq = 0;
  function makeMessage(id: string) {
    return {
      id,
      author: { id: "bot" },
      pinned: false,
      edit: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    };
  }
  const all = new Map<string, ReturnType<typeof makeMessage>>();
  function channel(id: string) {
    return {
      id,
      isTextBased: () => true,
      isSendable: () => true,
      isVoiceBased: () => id === voice,
      members: new Collection([[user, { user: { bot: false } }]]),
      permissionsFor: () => ({ has: () => true }),
      messages: {
        fetch: vi.fn(async (id: string) => {
          const m = all.get(id);
          if (!m) throw Object.assign(Error("missing"), { code: 10008 });
          return m;
        }),
      },
      send: vi.fn(async (_payload: unknown) => {
        const m = makeMessage(String(++seq));
        all.set(m.id, m);
        return m;
      }),
    };
  }
  const vc = channel(voice),
    fallback = channel("fallback");
  const guild = {
    id: guildId,
    available: true,
    preferredLocale: "en-US",
    members: { me: { voice: { channelId: voice } } },
    channels: {
      cache: new Collection([
        [voice, vc],
        ["fallback", fallback],
      ]),
    },
  };
  const p = {
    read: vi.fn(async () => s),
    getPanel: vi.fn(async () => ref),
    setPanel: vi.fn(async (_id: string, value: PanelRef | null) => {
      ref = value;
    }),
    voiceGone: vi.fn().mockResolvedValue(undefined),
  };
  const client = {
    user: { id: "bot" },
    guilds: { cache: new Collection([[guildId, guild]]) },
  } as unknown as Client;
  const manager = new Panels(client, p as unknown as Platform, vi.fn());
  return { manager, p, s, getRef: () => ref, all, vc, fallback, guild, client };
}
describe("Panel recovery with simulated Discord transport", () => {
  it("serializes concurrent writes, restores and replaces deleted messages", async () => {
    const h = panelHarness();
    let restart: Panels | undefined;
    try {
      await Promise.all([
        h.manager.refresh(guildId),
        h.manager.refresh(guildId),
      ]);
      expect(h.vc.send).toHaveBeenCalledTimes(1);
      h.manager.stop();
      restart = new Panels(h.client, h.p as unknown as Platform, vi.fn());
      await restart.refresh(guildId);
      expect(h.vc.send).toHaveBeenCalledTimes(1);
      expect(h.all.get("1")?.edit).toHaveBeenCalledOnce();
      h.all.delete("1");
      await restart.refresh(guildId);
      expect(h.getRef()?.messageId).toBe("2");
    } finally {
      h.manager.stop();
      restart?.stop();
    }
  });
  it("keeps message ownership across rate limits", async () => {
    const h = panelHarness();
    try {
      await h.manager.refresh(guildId);
      h.all
        .get("1")!
        .edit.mockRejectedValueOnce(
          Object.assign(Error("rate limited"), { code: 429 }),
        );
      await expect(h.manager.refresh(guildId)).rejects.toThrow("rate limited");
      expect(h.vc.send).toHaveBeenCalledOnce();
      await h.manager.refresh(guildId);
      expect(h.getRef()?.messageId).toBe("1");
    } finally {
      h.manager.stop();
    }
  });
  it("relocates to a fallback without exposing track metadata", async () => {
    const h = panelHarness();
    try {
      await h.manager.refresh(guildId);
      h.s.settings.fallbackChannelId = "fallback";
      h.vc.isSendable = () => false;
      await h.manager.refresh(guildId);
      expect(h.getRef()?.channelId).toBe("fallback");
      expect(h.fallback.send).toHaveBeenCalledOnce();
      const raw = JSON.stringify(h.fallback.send.mock.calls[0]![0]);
      expect(raw).not.toContain("Midnight");
      expect(raw).not.toContain(user);
      expect(raw).toContain("Voice chat is unavailable");
    } finally {
      h.manager.stop();
    }
  });
});
describe("Discord access and acknowledgement", () => {
  it("defers before command execution and propagates the idempotency key", async () => {
    const order: string[] = [];
    const fakeGuild = { channels: { cache: new Collection() } };
    const run = vi.fn(async () => {
      order.push("run");
      return { message: "Paused." };
    });
    const h = createInteractions(
      { run } as unknown as Control,
      {} as Platform,
      {} as Panels,
      { applicationId: "1", ownerIds: [] },
    );
    const i = {
      id: "unique",
      guildId,
      guild: fakeGuild,
      locale: "en",
      user: { id: user },
      member: {
        id: user,
        voice: { channel: null },
        roles: { cache: new Collection() },
        permissions: { has: () => false },
        guild: fakeGuild,
      },
      commandName: "pause",
      options: { getSubcommand: () => null, data: [] },
      isAutocomplete: () => false,
      isChatInputCommand: () => true,
      isButton: () => false,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      inCachedGuild: () => true,
      deferReply: vi.fn(async () => {
        order.push("ack");
      }),
      editReply: vi.fn().mockResolvedValue({}),
    };
    await h.handle(i as unknown as Interaction);
    expect(order).toEqual(["ack", "run"]);
    expect(i.deferReply).toHaveBeenCalledWith({
      flags: MessageFlags.Ephemeral,
    });
    expect(run).toHaveBeenCalledWith(
      guildId,
      expect.objectContaining({ id: user }),
      "pause",
      {},
      "unique",
    );
    expect(i.editReply).toHaveBeenCalledOnce();
    h.stop();
  });
  it("rejects private-room snapshots even for a guild member", async () => {
    const h = panelHarness();
    h.vc.permissionsFor = () => ({ has: () => false });
    Object.assign(h.guild.members, { fetch: async () => ({ guild: h.guild }) });
    const c = createControl(h.client, h.p as unknown as Platform, {
      applicationId: "1",
      ownerIds: [],
    });
    await expect(c.read(guildId, user)).rejects.toThrow("private");
    h.vc.permissionsFor = () => ({ has: () => true });
    await expect(c.read(guildId, user)).resolves.toEqual(h.s);
  });
  it("rejects granting no-prefix mode to bot accounts via slash command", async () => {
    const run = vi.fn(async () => ({ message: "Done." }));
    const h = createInteractions(
      { run } as unknown as Control,
      {} as Platform,
      {} as Panels,
      { applicationId: "1", ownerIds: [] },
    );
    const botInt = {
      id: "bot-target-check",
      guildId,
      guild: { channels: { cache: new Collection() } },
      locale: "en",
      user: { id: user },
      member: {
        id: user,
        voice: { channel: null },
        roles: { cache: new Collection() },
        permissions: { has: () => true },
        guild: { channels: { cache: new Collection() } },
      },
      commandName: "prefix",
      options: {
        getSubcommand: () => "noprefix",
        getUser: (name: string) =>
          name === "member" ? { id: "901234567890123456", bot: true } : null,
        data: [
          {
            name: "noprefix",
            options: [
              { name: "action", value: "add" },
              { name: "member", value: "901234567890123456" },
            ],
          },
        ],
      },
      isAutocomplete: () => false,
      isChatInputCommand: () => true,
      isButton: () => false,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      inCachedGuild: () => true,
      deferred: true,
      replied: false,
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue({}),
      reply: vi.fn().mockResolvedValue({}),
    };
    await h.handle(botInt as unknown as Interaction);
    expect(run).not.toHaveBeenCalled();
    expect(botInt.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Bots cannot"),
      }),
    );
    h.stop();
  });
  it("skips redundant scheduled edits when panel content hash is unchanged while allowing explicit refresh", async () => {
    vi.useFakeTimers();
    const h = panelHarness();
    h.s.state.paused = true;
    try {
      await h.manager.refresh(guildId);
      const m = h.all.get("1")!;
      expect(h.vc.send).toHaveBeenCalledOnce();
      expect(m.edit).not.toHaveBeenCalled();

      h.manager.schedule(guildId, 0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(m.edit).not.toHaveBeenCalled();

      await h.manager.refresh(guildId);
      expect(m.edit).toHaveBeenCalledOnce();
    } finally {
      h.manager.stop();
      vi.useRealTimers();
    }
  });
  it("moves the panel to the bottom after user input or when the active track changes, unless pinned", async () => {
    vi.useFakeTimers();
    const h = panelHarness();
    try {
      await h.manager.refresh(guildId);
      const m1 = h.all.get("1")!;
      expect(h.vc.send).toHaveBeenCalledTimes(1);
      expect(h.manager.isCurrent(guildId, "1")).toBe(true);

      // User input in channel schedules a repost to the bottom and retires the previous message.
      h.manager.repost(guildId, 400);
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.vc.send).toHaveBeenCalledTimes(2);
      expect(m1.delete).toHaveBeenCalledTimes(1);
      const m2 = h.all.get("2")!;
      expect(h.manager.isCurrent(guildId, "2")).toBe(true);
      expect(h.manager.isCurrent(guildId, "1")).toBe(false);

      // Gateway MessageDelete for the retired panel does not trigger a loop.
      await h.manager.deleted(guildId, "1");
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.vc.send).toHaveBeenCalledTimes(2);
      expect(m2.delete).not.toHaveBeenCalled();

      // Track advances to the next song -> old panel retired, new panel posted at bottom.
      h.s.state.current = { ...track, id: "t2", title: "Second Track" };
      h.manager.schedule(guildId, 0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.vc.send).toHaveBeenCalledTimes(3);
      expect(m2.delete).toHaveBeenCalledTimes(1);
      const m3 = h.all.get("3")!;
      expect(h.manager.isCurrent(guildId, "3")).toBe(true);

      // Playing song finishes (queue empty) -> moves panel down once more.
      h.s.state.current = null;
      h.manager.schedule(guildId, 0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.vc.send).toHaveBeenCalledTimes(4);
      expect(m3.delete).toHaveBeenCalledTimes(1);
      const m4 = h.all.get("4")!;
      expect(h.manager.isCurrent(guildId, "4")).toBe(true);

      // Pinned panels remain edited in place rather than deleting/reposting.
      h.s.settings.pinPanel = true;
      h.s.state.current = { ...track, id: "t3", title: "Pinned Track" };
      h.manager.repost(guildId, 400);
      await vi.advanceTimersByTimeAsync(2000);
      expect(h.vc.send).toHaveBeenCalledTimes(4);
      expect(m4.delete).not.toHaveBeenCalled();
      expect(m4.edit).toHaveBeenCalled();
    } finally {
      h.manager.stop();
      vi.useRealTimers();
    }
  });
});
