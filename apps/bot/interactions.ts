import { randomBytes } from "node:crypto";
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type InteractionEditReplyOptions,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import { EQ_PRESETS, FILTER_NAMES } from "../../packages/engine/filters.js";
import { PlayerError } from "../../packages/engine/state.js";
import {
  PublicError,
  type Args,
  type Platform,
  type Result,
  type Snapshot,
} from "../../packages/core/contracts.js";
import {
  downloadPlaylistAttachment,
  isAudioAttachmentName,
  playlistAttachmentFormat,
} from "./attachments.js";
import { memberActor, type BotConfig, type Control } from "./control.js";
import { language, t, publicError } from "./locale.js";
import { editFields, panelId, parsePanelId } from "./panel.js";
import type { Panels } from "./panels.js";

type Input =
  | ChatInputCommandInteraction<"cached">
  | ButtonInteraction<"cached">
  | StringSelectMenuInteraction<"cached">
  | ModalSubmitInteraction<"cached">;
type Selection = {
  expires: number;
  user: string;
  guild: string;
  choices: string[];
};

async function slashArgs(i: ChatInputCommandInteraction<"cached">) {
  const sub = i.options.getSubcommand(false);
  const data = sub ? (i.options.data[0]?.options ?? []) : i.options.data;
  const command = i.commandName + (sub ? " " + sub : "");
  const args: Args = {};
  for (const o of data) {
    if (o.name === "attachment") {
      const file = i.options.getAttachment(o.name, true);
      if (data.some((x) => x.name === "query"))
        throw new PublicError("Choose one track query or one attachment.");
      if (playlistAttachmentFormat(file.name)) {
        const downloaded = await downloadPlaylistAttachment(file);
        args.urls = downloaded.content;
        args.format = downloaded.format;
      } else {
        if (file.size > 24 * 1024 * 1024 || !isAudioAttachmentName(file.name)) {
          throw new PublicError(
            "Attach an MP3, WAV, FLAC, OGG, AAC or M4A file (up to 24 MiB) or a .csv/.txt playlist file (up to 256 KiB).",
          );
        }
        args.query = file.url;
      }
    } else if (o.name === "file") {
      const file = i.options.getAttachment(o.name, true);
      if (data.some((x) => x.name === "urls"))
        throw new PublicError(
          "Choose either pasted tracks or one uploaded file.",
        );
      const downloaded = await downloadPlaylistAttachment(file);
      args.urls = downloaded.content;
      args.format = downloaded.format;
    } else if (o.value !== undefined) args[o.name] = o.value;
  }
  if (command === "play" && args.urls !== undefined) {
    return { command: "queue import", args };
  }
  if (command === "play" && args.query === undefined)
    throw new PublicError(
      "Provide a track query, URL, or attach an audio or .csv/.txt file.",
    );
  if (
    (command === "queue import" || command === "playlist import") &&
    args.urls === undefined
  ) {
    throw new PublicError(
      "Paste tracks or attach a .csv or .txt playlist file.",
    );
  }
  if (
    command === "equalizer" &&
    args.preset === undefined &&
    args.bands === undefined
  ) {
    throw new PublicError(
      "Choose an equalizer preset or supply 15 comma-separated band gains.",
    );
  }
  if (
    command === "prefix noprefix" &&
    i.options.getUser("member")?.bot &&
    ["add", "toggle"].includes(String(args.action ?? ""))
  ) {
    throw new PublicError("Bots cannot be granted no-prefix mode.");
  }
  return { command, args };
}

function panelCommand(
  action: string,
  snap: Snapshot,
  values: Args,
): { command: string; args: Args } {
  const state = snap.state;
  switch (action) {
    case "add":
      return { command: "play", args: values };
    case "import":
      return { command: "queue import", args: values };
    case "voldown":
    case "volup":
      return {
        command: "volume",
        args: {
          value: Math.max(
            0,
            Math.min(
              snap.settings.maxVolume,
              state.volume + (action === "volup" ? 5 : -5),
            ),
          ),
        },
      };
    case "mute":
      return { command: state.muted ? "unmute" : "mute", args: {} };
    case "forward":
    case "rewind":
      return { command: action, args: { seconds: 15 } };
    case "autoplay":
      return { command: action, args: { enabled: !state.autoplay } };
    case "loop":
      return {
        command: action,
        args: {
          mode:
            state.loop === "off"
              ? "track"
              : state.loop === "track"
                ? "queue"
                : "off",
        },
      };
    case "queue":
      return { command: "queue view", args: values };
    case "shuffle":
    case "clear":
    case "jump":
    case "remove":
      return { command: "queue " + action, args: values };
    case "movequeue":
      return { command: "queue move", args: values };
    case "filterapply":
      return { command: "filter set", args: values };
    case "eqapply":
      return { command: "equalizer", args: { preset: values.preset } };
    case "filterreset":
      return { command: "filter reset", args: {} };
    case "voteskip":
    case "favorite":
    case "favorites":
    case "settings":
    case "lyrics":
    case "previous":
    case "restart":
    case "pause":
    case "resume":
    case "seek":
    case "skip":
    case "stop":
    case "search":
    case "leave":
      return { command: action, args: values };
    default:
      throw new PublicError("Unknown player control.");
  }
}

export function validatePanel(
  storedId: string | undefined,
  origin: string | undefined,
  expected: number,
  snap: Snapshot,
  voiceId: string | null,
  locale: string,
) {
  if (!storedId || storedId !== origin || snap.revision !== expected)
    throw new PublicError(t(locale, "stale"));
  if (!voiceId || voiceId !== snap.state.voiceChannelId)
    throw new PublicError(t(locale, "needvoice"));
}

function response(
  result: Result,
  command: string,
): InteractionEditReplyOptions {
  const payload: InteractionEditReplyOptions = {
    content: result.message.slice(0, 1950) || "Done.",
    allowedMentions: { parse: [] },
  };
  if (command.endsWith(" export") && result.data !== undefined) {
    const file = Buffer.from(JSON.stringify(result.data, null, 2));
    if (file.byteLength > 8 * 1024 * 1024)
      throw new PublicError(
        "This export exceeds the Discord attachment size limit.",
      );
    payload.files = [
      new AttachmentBuilder(file, {
        name: command.replace(/ /g, "-") + ".json",
      }),
    ];
  } else if (result.message.length > 1950) {
    payload.files = [
      new AttachmentBuilder(Buffer.from(result.message.slice(0, 1024 * 1024)), {
        name: "results.txt",
      }),
    ];
  }
  return payload;
}

export function createInteractions(
  control: Control,
  platform: Platform,
  panels: Panels,
  config: BotConfig,
) {
  const selections = new Map<string, Selection>();
  const suggestions = new Map<string, string[]>();
  let closed = false;
  const log = config.onError ?? ((scope, e) => console.error(scope, e));

  function remember(guild: string, query: string) {
    if (query.startsWith("https:") || query.length > 100) return;
    const existing = suggestions.get(guild) ?? [];
    suggestions.delete(guild);
    const list = [query, ...existing.filter((q) => q !== query)].slice(0, 12);
    suggestions.set(guild, list);
    if (suggestions.size > 1000)
      suggestions.delete(suggestions.keys().next().value!);
  }

  function pick(user: string, guild: string, choices: string[]) {
    for (const [k, v] of selections)
      if (v.expires <= Date.now()) selections.delete(k);
    if (selections.size >= 1000)
      selections.delete(selections.keys().next().value!);
    const id = randomBytes(10).toString("hex");
    selections.set(id, { expires: Date.now() + 120000, user, guild, choices });
    return id;
  }

  async function deliver(
    i: Input,
    command: string,
    args: Args,
    result: Result,
  ) {
    const payload = response(result, command);
    if (command === "search" && Array.isArray(result.data)) {
      const rows = result.data.slice(0, 10).flatMap((v: unknown) => {
        if (
          !v ||
          typeof v !== "object" ||
          !("title" in v) ||
          typeof v.title !== "string"
        )
          return [];
        const title = v.title;
        const artist =
          "artist" in v && typeof v.artist === "string" ? v.artist : "";
        return [
          {
            title: title.slice(0, 100) || "Track",
            artist: artist.slice(0, 100),
            query:
              "url" in v && typeof v.url === "string"
                ? v.url
                : (artist + " " + title).trim().slice(0, 200),
          },
        ];
      });
      if (rows.length) {
        const key = pick(
          i.user.id,
          i.guildId,
          rows.map((r) => r.query),
        );
        payload.components = [
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId("pick:" + key)
              .setPlaceholder("Play a search result")
              .setOptions(
                rows.map((r, index) => ({
                  label: r.title,
                  value: String(index),
                  ...(r.artist ? { description: r.artist } : {}),
                })),
              ),
          ),
        ];
      }
    }
    if (command === "queue view" && !args.query) {
      const page = Number(args.page ?? 1);
      const snap = await platform.read(i.guildId);
      if (snap.state.queue.length > 10 || page > 1) {
        payload.components = [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setStyle(ButtonStyle.Secondary)
              .setLabel("Previous page")
              .setCustomId(
                "pages:" + snap.revision + ":" + Math.max(1, page - 1),
              )
              .setDisabled(page <= 1),
            new ButtonBuilder()
              .setStyle(ButtonStyle.Secondary)
              .setLabel("Next page")
              .setCustomId("pages:" + snap.revision + ":" + (page + 1))
              .setDisabled(page * 10 >= snap.state.queue.length),
          ),
        ];
      }
    }
    if (["favorites", "queue history", "history", "lyrics"].includes(command)) {
      const rows = Array.isArray(result.data) ? result.data : [];
      const page = Math.max(1, Number(args.page ?? 1));
      const snap = await platform.read(i.guildId);
      const key = command === "queue history" ? "qhistory" : command;
      const hasMore =
        command === "lyrics"
          ? /\s·\s(\d+)\/(\d+)$/.test(result.message) &&
            (() => {
              const m = /(\d+)\/(\d+)$/.exec(result.message);
              return m ? Number(m[1]) < Number(m[2]) : false;
            })()
          : command === "history"
            ? rows.length >= 25
            : rows.length >= (command === "favorites" ? 20 : 10);
      const curPage =
        command === "lyrics"
          ? (() => {
              const m = /(\d+)\/(\d+)$/.exec(result.message);
              return m ? Number(m[1]) : page;
            })()
          : page;
      if (curPage > 1 || hasMore) {
        payload.components = [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setStyle(ButtonStyle.Secondary)
              .setLabel("Previous page")
              .setCustomId(
                "pagesv:" +
                  key +
                  ":" +
                  snap.revision +
                  ":" +
                  Math.max(1, curPage - 1),
              )
              .setDisabled(curPage <= 1),
            new ButtonBuilder()
              .setStyle(ButtonStyle.Secondary)
              .setLabel("Next page")
              .setCustomId(
                "pagesv:" + key + ":" + snap.revision + ":" + (curPage + 1),
              )
              .setDisabled(!hasMore),
          ),
        ];
      }
    }
    if (
      command === "spotify connect" &&
      result.data &&
      typeof result.data === "object" &&
      "authorizeUrl" in result.data &&
      typeof (result.data as { authorizeUrl?: unknown }).authorizeUrl ===
        "string"
    ) {
      const url = (result.data as { authorizeUrl: string }).authorizeUrl;
      payload.components = [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setStyle(ButtonStyle.Link)
            .setLabel("Open Spotify Sign-In")
            .setURL(url),
          new ButtonBuilder()
            .setStyle(ButtonStyle.Success)
            .setLabel("Complete Spotify Sign-In")
            .setCustomId("spmodal:" + i.user.id),
        ),
      ];
    }
    if (command === "spotify status") {
      const connected = Boolean(
        result.data &&
        typeof result.data === "object" &&
        "connected" in result.data &&
        (result.data as { connected?: unknown }).connected,
      );
      const buttons = [
        new ButtonBuilder()
          .setStyle(ButtonStyle.Primary)
          .setLabel(connected ? "Reconnect Spotify" : "Connect Spotify")
          .setCustomId("spaction:connect:" + i.user.id),
      ];
      if (connected) {
        buttons.push(
          new ButtonBuilder()
            .setStyle(ButtonStyle.Danger)
            .setLabel("Disconnect Spotify")
            .setCustomId("spaction:disconnect:" + i.user.id),
        );
      }
      payload.components = [
        new ActionRowBuilder<ButtonBuilder>().addComponents(buttons),
      ];
    }
    if (
      [
        "play",
        "playnext",
        "join",
        "queue add",
        "queue import",
        "radio",
        "playlist play",
        "queue load",
      ].includes(command)
    ) {
      const snap = await platform.read(i.guildId);
      const guild = i.guild;
      const target = snap.state.voiceChannelId
        ? guild.channels.cache.get(snap.state.voiceChannelId)
        : null;
      const me = guild.members.me;
      if (
        target &&
        me &&
        target.isVoiceBased() &&
        !target
          .permissionsFor(me)
          .has(["ViewChannel", "SendMessages", "ReadMessageHistory"])
      ) {
        const fallback = snap.settings.fallbackChannelId;
        const note = fallback
          ? "Player controls use <#" +
            fallback +
            "> because voice chat permissions are missing."
          : "Grant View Channel, Send Messages and Read Message History in voice chat, or use /setup channel to set a fallback.";
        payload.content = String(payload.content).slice(0, 1650) + "\n" + note;
      }
    }
    await i.editReply(payload);
  }

  async function run(i: Input) {
    const locale = language(i.locale, config.defaultLanguage);
    const isPanel = !i.isChatInputCommand() && i.customId.startsWith("mix:");
    const parsed =
      isPanel && !i.isChatInputCommand() ? parsePanelId(i.customId) : undefined;
    const selected =
      i.isStringSelectMenu() && parsed?.action === "tools"
        ? i.values[0]
        : parsed?.action;
    if (i.isButton() && /^spmodal:(\d{16,22})$/.test(i.customId)) {
      const targetUser = i.customId.split(":")[1];
      if (targetUser !== i.user.id) {
        throw new PublicError(
          "Only the member who started Spotify sign-in can complete it.",
        );
      }
      const modal = new ModalBuilder()
        .setCustomId("spcomplete:" + i.user.id)
        .setTitle("Complete Spotify Sign-In");
      modal.addLabelComponents(
        new LabelBuilder()
          .setLabel("Paste the callback URL or code & state")
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId("redirect")
              .setPlaceholder(
                "http://127.0.0.1:8888/auth/spotify/callback?code=...&state=...",
              )
              .setStyle(TextInputStyle.Paragraph)
              .setRequired(true)
              .setMaxLength(2048),
          ),
      );
      await i.showModal(modal);
      return;
    }
    if (
      (i.isButton() || i.isStringSelectMenu()) &&
      selected &&
      Object.hasOwn(editFields, selected) &&
      parsed
    ) {
      const form = editFields[selected]!;
      const modal = new ModalBuilder()
        .setCustomId(panelId(parsed.revision, selected) + ":" + i.message.id)
        .setTitle(form.title);
      for (const [key, label, max, style] of form.fields) {
        const input = new TextInputBuilder()
          .setCustomId(key)
          .setStyle(
            style === "paragraph"
              ? TextInputStyle.Paragraph
              : TextInputStyle.Short,
          )
          .setRequired(true)
          .setMaxLength(max);
        if (selected === "import" && key === "urls") {
          input.setPlaceholder(
            "Track Name, Artist OR one song/URL per line (use /queue import file: for large .csv files)",
          );
        }
        modal.addLabelComponents(
          new LabelBuilder().setLabel(label).setTextInputComponent(input),
        );
      }
      await i.showModal(modal);
      return;
    }
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const a = memberActor(i.member);
    let command: string;
    let args: Args = {};
    if (i.isChatInputCommand()) ({ command, args } = await slashArgs(i));
    else if (
      i.isButton() &&
      /^spaction:(connect|disconnect):(\d{16,22})$/.test(i.customId)
    ) {
      const [, spOp, targetUser] = i.customId.split(":");
      if (targetUser !== i.user.id) {
        throw new PublicError(
          "You can only manage your own Spotify connection.",
        );
      }
      command =
        spOp === "disconnect" ? "spotify disconnect" : "spotify connect";
    } else if (
      i.isModalSubmit() &&
      /^spcomplete:(\d{16,22})$/.test(i.customId)
    ) {
      const targetUser = i.customId.split(":")[1];
      if (targetUser !== i.user.id) {
        throw new PublicError(
          "Only the member who started Spotify sign-in can complete it.",
        );
      }
      command = "spotify complete";
      args = { redirect: i.fields.getTextInputValue("redirect") };
    } else if (i.isStringSelectMenu() && i.customId.startsWith("pick:")) {
      const key = i.customId.slice(5);
      const cached = selections.get(key);
      const choice = cached?.choices[Number(i.values[0])];
      if (
        !cached ||
        cached.user !== i.user.id ||
        cached.guild !== i.guildId ||
        cached.expires <= Date.now() ||
        !choice
      ) {
        throw new PublicError("Search expired. Run /search again.");
      }
      selections.delete(key);
      command = "play";
      args = { query: choice };
    } else if (i.isButton() && /^pages:\d+:\d+$/.test(i.customId)) {
      const [, rev, page] = i.customId.split(":");
      const snap = await platform.read(i.guildId);
      if (snap.revision !== Number(rev))
        throw new PublicError(t(locale, "stale"));
      command = "queue view";
      args = { page: Number(page) };
    } else if (
      i.isButton() &&
      /^pagesv:(qhistory|favorites|history|lyrics):\d+:\d+$/.test(i.customId)
    ) {
      const [, kind, rev, page] = i.customId.split(":");
      const snap = await platform.read(i.guildId);
      if (snap.revision !== Number(rev))
        throw new PublicError(t(locale, "stale"));
      command = kind === "qhistory" ? "queue history" : kind!;
      args = { page: Number(page) };
    } else {
      if (!parsed || !selected) throw new PublicError(t(locale, "stale"));
      const [snap, ref] = await Promise.all([
        platform.read(i.guildId),
        platform.getPanel(i.guildId),
      ]);
      const origin = parsed.origin ?? i.message?.id;
      validatePanel(
        ref?.messageId,
        origin,
        parsed.revision,
        snap,
        a.voiceChannelId,
        locale,
      );
      if (selected === "refresh") {
        await panels.refresh(i.guildId);
        await i.editReply("Panel refreshed.");
        return;
      }
      if (selected === "filters") {
        const id = panelId(parsed.revision, "filterapply") + ":" + origin;
        const select = new StringSelectMenuBuilder()
          .setCustomId(id)
          .setPlaceholder(t(locale, "filters"))
          .setMinValues(1)
          .setMaxValues(Math.min(5, FILTER_NAMES.length))
          .setOptions(
            FILTER_NAMES.map((value) => ({
              label: value,
              value,
              default: snap.state.filters.includes(value),
            })),
          );
        const reset = new ButtonBuilder()
          .setCustomId(panelId(parsed.revision, "filterreset") + ":" + origin)
          .setStyle(ButtonStyle.Secondary)
          .setLabel("Reset filters");
        await i.editReply({
          content: t(locale, "filters"),
          components: [
            new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
              select,
            ),
            new ActionRowBuilder<ButtonBuilder>().addComponents(reset),
          ],
        });
        return;
      }
      if (selected === "equalizer") {
        const id = panelId(parsed.revision, "eqapply") + ":" + origin;
        const select = new StringSelectMenuBuilder()
          .setCustomId(id)
          .setPlaceholder("Choose an equalizer preset")
          .setMinValues(1)
          .setMaxValues(1)
          .setOptions(
            Object.keys(EQ_PRESETS).map((preset) => ({
              label: preset.charAt(0).toUpperCase() + preset.slice(1),
              value: preset,
            })),
          );
        const reset = new ButtonBuilder()
          .setCustomId(panelId(parsed.revision, "filterreset") + ":" + origin)
          .setStyle(ButtonStyle.Secondary)
          .setLabel("Reset audio settings");
        await i.editReply({
          content: "Equalizer presets",
          components: [
            new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
              select,
            ),
            new ActionRowBuilder<ButtonBuilder>().addComponents(reset),
          ],
        });
        return;
      }
      if (selected === "spotify") {
        command = "spotify status";
      } else {
        if (i.isModalSubmit()) {
          for (const [key] of editFields[selected]?.fields ?? []) {
            const raw = i.fields.getTextInputValue(key);
            const textField = key === "query" || key === "urls";
            if (!textField && !/^\d{1,6}$/.test(raw))
              throw new PublicError("Enter a whole number.");
            args[key] = textField ? raw : Number(raw);
          }
        } else if (selected === "filterapply" && i.isStringSelectMenu())
          args.preset = i.values.join(",");
        else if (selected === "eqapply" && i.isStringSelectMenu())
          args.preset = i.values[0]!;
        ({ command, args } = panelCommand(selected, snap, args));
        args.expectedRevision = parsed.revision;
      }
    }
    const result = await control.run(i.guildId, a, command, args, i.id);
    if (
      (command === "search" || command === "play") &&
      typeof args.query === "string"
    )
      remember(i.guildId + "/" + i.user.id, args.query);
    await deliver(i, command, args, result);
    if (
      i.isChatInputCommand() &&
      panels.tracksChannel?.(i.guildId, i.channelId)
    )
      panels.repost?.(i.guildId, 400);
  }

  return {
    async handle(interaction: Interaction) {
      if (closed) return;
      if (interaction.isAutocomplete()) {
        const focused = interaction.options.getFocused(true);
        const value = String(focused.value).toLowerCase();
        if (interaction.commandName === "filter" && focused.name === "preset") {
          await interaction.respond(
            FILTER_NAMES.filter((f) => f.includes(value))
              .slice(0, 25)
              .map((f) => ({ name: f, value: f })),
          );
          return;
        }
        const guild = (interaction.guildId ?? "") + "/" + interaction.user.id;
        await interaction.respond(
          (suggestions.get(guild) ?? [])
            .filter((s) => s.toLowerCase().includes(value))
            .slice(0, 10)
            .map((s) => ({ name: s, value: s })),
        );
        return;
      }
      if (
        !interaction.isChatInputCommand() &&
        !interaction.isButton() &&
        !interaction.isStringSelectMenu() &&
        !interaction.isModalSubmit()
      )
        return;
      if (!interaction.inCachedGuild()) {
        await interaction.reply({
          content: t(language(interaction.locale), "guildonly"),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      try {
        await run(interaction);
      } catch (e) {
        const userVisible =
          e instanceof PublicError || e instanceof PlayerError;
        let ref: string | undefined;
        if (!userVisible) {
          ref = randomBytes(4).toString("hex");
          log("discord.interaction#" + ref, e);
        }
        let preference: string | null = null;
        try {
          preference =
            (await platform.userLocale?.(interaction.user.id)) ?? null;
        } catch (err) {
          log("locale.preference", err);
        }
        const locale = language(
          preference,
          interaction.locale,
          config.defaultLanguage,
        );
        const content = userVisible
          ? publicError(e.message, locale).slice(0, 1800)
          : t(locale, "failed") + (ref ? " (ref: " + ref + ")" : "");
        const msg = { content, allowedMentions: { parse: [] as never[] } };
        if (interaction.deferred || interaction.replied)
          await interaction.editReply(msg);
        else await interaction.reply({ ...msg, flags: MessageFlags.Ephemeral });
      }
    },
    stop() {
      closed = true;
      selections.clear();
      suggestions.clear();
    },
  };
}
