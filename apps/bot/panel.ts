import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  escapeMarkdown,
  MessageFlags,
  SectionBuilder,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from "discord.js";
import { position, queueDuration } from "../../packages/engine/state.js";
import type { ImportProgress } from "../../packages/engine/providers.js";
import type { Snapshot } from "../../packages/core/contracts.js";
import { t, type LabelKey } from "./locale.js";

export function duration(ms: number) {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(secs / 60);
  return (
    (minutes >= 60
      ? Math.floor(minutes / 60) + ":" + String(minutes % 60).padStart(2, "0")
      : String(minutes)) +
    ":" +
    String(secs % 60).padStart(2, "0")
  );
}

export function progress(ms: number, total: number) {
  const completed =
    total > 0 ? Math.min(11, Math.max(0, Math.floor((12 * ms) / total))) : 0;
  return "━".repeat(completed) + "●" + "─".repeat(11 - completed);
}

function clean(value: string, max = 130) {
  return escapeMarkdown(
    value
      .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, " ")
      .slice(0, max),
  )
    .replace(/@/g, "@\u200b")
    .replace(/</g, "‹");
}

function imageUrl(value: string | undefined) {
  if (!value || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password)
      return url.href;
  } catch {
    return;
  }
}

export function panelId(revision: number, action: string) {
  return "mix:" + revision + ":" + action;
}

export function parsePanelId(id: string) {
  const match = /^mix:(\d{1,15}):([a-z0-9_-]{1,32})(?::(\d{1,20}))?$/.exec(id);
  if (!match) return;
  return { revision: Number(match[1]), action: match[2]!, origin: match[3] };
}

const extra: [string, LabelKey | string][] = [
  ["add", "add"],
  ["import", "Import playlist"],
  ["spotify", "Spotify account"],
  ["search", "Search"],
  ["restart", "Restart"],
  ["seek", "Seek to time"],
  ["rewind", "Rewind 15 seconds"],
  ["forward", "Forward 15 seconds"],
  ["mute", "Mute / unmute"],
  ["shuffle", "shuffle"],
  ["loop", "loop"],
  ["autoplay", "autoplay"],
  ["remove", "Remove a track"],
  ["movequeue", "Move a track"],
  ["jump", "Jump to a track"],
  ["clear", "Clear queue"],
  ["lyrics", "Lyrics"],
  ["filters", "filters"],
  ["equalizer", "Equalizer presets"],
  ["voteskip", "Vote skip"],
  ["favorite", "favorite"],
  ["favorites", "Favorites"],
  ["settings", "settings"],
  ["leave", "Disconnect"],
  ["refresh", "Refresh panel"],
];

export const editFields: Record<
  string,
  {
    title: string;
    fields: [string, string, number, ("short" | "paragraph")?][];
  }
> = {
  add: {
    title: "Add music",
    fields: [["query", "Track, artist or URL", 2048]],
  },
  import: {
    title: "Import playlist (CSV, TXT or URLs)",
    fields: [["urls", "Paste CSV, TXT tracklist, or URLs", 4000, "paragraph"]],
  },
  search: {
    title: "Search music",
    fields: [["query", "Track or artist", 200]],
  },
  seek: {
    title: "Seek to position",
    fields: [["seconds", "Position in seconds", 6]],
  },
  remove: {
    title: "Remove track",
    fields: [["index", "Queue position (starts at 1)", 6]],
  },
  movequeue: {
    title: "Move track",
    fields: [
      ["from", "Original position", 6],
      ["to", "New position", 6],
    ],
  },
  jump: {
    title: "Jump to track",
    fields: [["index", "Queue position (starts at 1)", 6]],
  },
};

export function renderPanel(
  snap: Snapshot,
  locale: string,
  options: {
    fallback: boolean;
    voice: boolean;
    warning?: string;
    disabled?: boolean;
    importProgress?: ImportProgress;
  },
  now = Date.now(),
  controls = snap.state,
) {
  const s = snap.state;
  const track = s.current;
  const disabled = options.disabled || !s.voiceChannelId;
  const tr = (key: LabelKey) => t(locale, key);
  const val = (yes: boolean) => tr(yes ? "enabled" : "disabled");
  const statusLabel = track ? tr(s.paused ? "paused" : "playing") : tr("idle");
  const head = track
    ? "## Rainfall Music · " +
      statusLabel +
      "\n**" +
      clean(track.title) +
      "**\n" +
      tr("artist") +
      " · " +
      clean(track.artist) +
      (track.album ? "\n" + tr("album") + " · " + clean(track.album) : "")
    : "## Rainfall Music · " + statusLabel;
  const container = new ContainerBuilder().setAccentColor(
    snap.settings.panelColor ?? 0x1e88e5,
  );
  const text = new TextDisplayBuilder().setContent(
    options.fallback ? "## " + tr("more") : head,
  );
  const art = imageUrl(track?.artwork);
  if (art) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(text)
        .setThumbnailAccessory(
          new ThumbnailBuilder()
            .setURL(art)
            .setDescription(clean(track?.album ?? track?.title ?? "Artwork")),
        ),
    );
  } else {
    container.addTextDisplayComponents(text);
  }
  const playing = position(s, now);
  const remaining =
    track && !track.isStream && !s.paused && track.durationMs > playing
      ? Math.floor((now + (track.durationMs - playing)) / 1000)
      : 0;
  const upcoming = s.queue.slice(0, 5);
  const qDur = queueDuration(s.queue);
  const queueLines = upcoming.length
    ? upcoming
        .map(
          (item, i) =>
            String(i + 1).padStart(2, "0") +
            ". " +
            clean(item.title, 70) +
            " — " +
            clean(item.artist, 40) +
            (item.isStream
              ? " (LIVE)"
              : " (" + duration(item.durationMs) + ")"),
        )
        .join("\n") +
      "\nTotal · " +
      s.queue.length +
      " queued · " +
      duration(qDur.totalMs) +
      (qDur.liveCount ? " (+" + qDur.liveCount + " live)" : "")
    : tr("empty");
  const details = [
    track &&
      (track.isStream
        ? "● " + tr("live")
        : duration(playing) +
          "  " +
          progress(playing, track.durationMs) +
          "  " +
          duration(track.durationMs) +
          (remaining > 0 ? "  ·  <t:" + remaining + ":R>" : "")),
    track &&
      tr("requester") +
        " · " +
        (/^\d{16,20}$/.test(track.requestedBy)
          ? "<@" + track.requestedBy + ">"
          : clean(track.requestedBy)) +
        "   ·   " +
        tr("source") +
        " · " +
        clean(track.source),
    tr("volume") +
      " · " +
      (s.muted ? 0 : s.volume) +
      "%   ·   " +
      tr("queue") +
      " · " +
      s.queue.length +
      "   ·   " +
      tr("loop") +
      " · " +
      (s.loop === "off" ? tr("disabled") : s.loop),
    tr("shuffle") +
      " · " +
      val(s.shuffle) +
      "   ·   " +
      tr("autoplay") +
      " · " +
      val(s.autoplay) +
      ((s.crossfadeSeconds ?? 0) > 0
        ? "   ·   Crossfade · " + s.crossfadeSeconds + "s"
        : ""),
    tr("filters") +
      " · " +
      (s.filters.map((name) => clean(name, 30)).join(", ") || tr("disabled")) +
      "   ·   " +
      tr("voice") +
      " · " +
      tr(
        options.voice
          ? "connected"
          : s.voiceChannelId
            ? "connecting"
            : "disabled",
      ),
    "**" + tr("next") + "**\n" + queueLines,
    options.importProgress?.active &&
      "⏳ Importing playlist · " +
        options.importProgress.loaded +
        "/" +
        options.importProgress.total +
        (options.importProgress.skipped
          ? " (" + options.importProgress.skipped + " skipped)"
          : ""),
    options.warning && "⚠ " + clean(options.warning, 220),
    options.fallback && "⚠ " + tr("fallback"),
  ]
    .filter(Boolean)
    .join("\n");
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      options.fallback ? tr("fallback") : details,
    ),
  );
  const button = (
    action: string,
    label: string,
    style = ButtonStyle.Secondary,
    off = false,
  ) =>
    new ButtonBuilder()
      .setStyle(style)
      .setCustomId(panelId(snap.revision, action))
      .setLabel(label)
      .setDisabled(Boolean(disabled || off));
  container.addActionRowComponents(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      button(
        "previous",
        tr("previous"),
        ButtonStyle.Secondary,
        !controls.history.length,
      ),
      button(
        s.paused ? "resume" : "pause",
        tr(s.paused ? "resume" : "pause"),
        ButtonStyle.Primary,
        !controls.current,
      ),
      button("skip", tr("skip"), ButtonStyle.Secondary, !controls.current),
      button(
        "stop",
        tr("stop"),
        ButtonStyle.Danger,
        !controls.current && !controls.queue.length,
      ),
    ),
  );
  container.addActionRowComponents(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      button("voldown", "− 5%"),
      button("volup", "+ 5%"),
      button("queue", tr("queue")),
      button("add", tr("add"), ButtonStyle.Success),
    ),
  );
  const labels = new Set([
    "add",
    "favorite",
    "settings",
    "previous",
    "autoplay",
    "loop",
    "shuffle",
    "queue",
    "filters",
  ]);
  container.addActionRowComponents(
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(panelId(snap.revision, "tools"))
        .setPlaceholder(tr("more"))
        .setDisabled(Boolean(disabled))
        .setOptions(
          extra.map(([value, label]) => ({
            value,
            label: labels.has(label) ? tr(label as LabelKey) : label,
          })),
        ),
    ),
  );
  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2 as const,
    allowedMentions: { parse: [] as never[] },
  };
}
