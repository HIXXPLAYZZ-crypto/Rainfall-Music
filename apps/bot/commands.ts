import {
  ApplicationCommandOptionType as O,
  REST,
  Routes,
  type APIApplicationCommandBasicOption,
  type APIApplicationCommandSubcommandOption,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from "discord.js";
import { permissionKeys } from "../../packages/core/contracts.js";
import { EQ_PRESETS } from "../../packages/engine/filters.js";
import { descriptions, type LabelKey } from "./locale.js";

type Option = APIApplicationCommandBasicOption;
const str = (
  name: string,
  description: string,
  required = true,
  choices?: readonly string[],
  maxLength = 200,
): Option => ({
  type: O.String,
  name,
  description,
  required,
  ...(choices
    ? { choices: choices.map((value) => ({ name: value, value })) }
    : { max_length: maxLength }),
});
const integer = (
  name: string,
  description: string,
  min = 1,
  max = 100000,
  required = true,
): Option => ({
  type: O.Integer,
  name,
  description,
  required,
  min_value: min,
  max_value: max,
});
const bool = (
  name = "enabled",
  description = "Enable this setting",
  required = true,
): Option => ({
  type: O.Boolean,
  name,
  description,
  required,
});
const number = (
  name: string,
  desc: string,
  min: number,
  max: number,
): Option => ({
  type: O.Number,
  name,
  description: desc,
  min_value: min,
  max_value: max,
  required: true,
});
const query = (required = true): Option => ({
  type: O.String,
  name: "query",
  description: "Track, artist, search keywords or permitted URL",
  required,
  max_length: 2048,
  autocomplete: true,
});
const idx = integer("index", "Position starting at one");
const from = integer("from", "Original position starting at one");
const to = integer("to", "Destination position starting at one");
const page = integer("page", "Page starting at one", 1, 10000, false);
const listName = str(
  "name",
  "Playlist name or shared playlist ID",
  true,
  undefined,
  100,
);
const urls = (required = true) =>
  str(
    "urls",
    "Track URLs, queries, CSV rows or playlist text",
    required,
    undefined,
    4000,
  );
const playlistFile: Option = {
  type: O.Attachment,
  name: "file",
  description: "Upload a .csv or .txt playlist export (up to 256 KiB)",
  required: false,
};
const role: Option = {
  type: O.Role,
  name: "role",
  description: "Discord role",
  required: true,
};
const memberOption = (required = false): Option => ({
  type: O.User,
  name: "member",
  description: "Discord member (defaults to you)",
  required,
});
const confirm = bool("confirm", "Confirm this operation");
const secs = integer("seconds", "Time in seconds", 0, 604800);
const attachment: Option = {
  type: O.Attachment,
  name: "attachment",
  description: "An audio file or .csv/.txt playlist export",
  required: false,
};
const kind = str("kind", "Library category", false, [
  "track",
  "artist",
  "album",
]);
const period = str("period", "Listening window", false, [
  "day",
  "week",
  "month",
  "year",
]);
const advancedKeys = [
  "maxVolume",
  "maxPerUser",
  "maxPlaylist",
  "emptySeconds",
  "panelRefreshSeconds",
  "crossfadeSeconds",
  "defaultLoop",
  "djOnly",
  "fair",
  "panelColor",
  "restrictedChannels",
  "managerRoleIds",
  "djRoleIds",
  "logChannelId",
] as const;
const names = (rows: Record<string, string>): Spec[] =>
  Object.entries(rows).map(([name, description]) => ({ name, description }));
type Spec = {
  name: string;
  description: string;
  options?: Option[];
  key?: LabelKey;
};
const def = (
  name: string,
  description: string,
  options?: Option[],
  key?: LabelKey,
): Spec => ({ name, description, options, key });

const rootCommands: Spec[] = [
  def(
    "play",
    "Play a track, playlist or attached audio file",
    [query(false), attachment],
    "add",
  ),
  def("search", "Find tracks to add to the player", [query()], "browse"),
  def("playnext", "Insert a request at the head of the queue", [query()]),
  def("radio", "Play an approved radio or live audio URL", [query()]),
  def("pause", "Pause the current track", [], "pause"),
  def("resume", "Resume playback", [], "resume"),
  def("stop", "Stop playback and clear the queue", [], "stop"),
  def("skip", "Advance to the next track", [], "skip"),
  def("previous", "Return to the previous track", [], "previous"),
  def("nowplaying", "Show the current track and player state", [], "playing"),
  def("restart", "Restart the current track"),
  def("replay", "Replay the current track"),
  def("seek", "Seek to an absolute playback position", [secs]),
  def("forward", "Seek forward by a number of seconds", [secs]),
  def("rewind", "Seek backward by a number of seconds", [secs]),
  def(
    "volume",
    "Set the playback volume",
    [integer("value", "Volume in percent", 0, 100)],
    "volume",
  ),
  def("mute", "Mute playback"),
  def("unmute", "Restore playback volume"),
  def("join", "Join your current voice channel"),
  def("leave", "Disconnect from voice"),
  def("move", "Move the player to your voice channel"),
  def("voteskip", "Vote to skip this track"),
  def(
    "loop",
    "Set the playback repeat mode",
    [str("mode", "Repeat mode", true, ["off", "track", "queue"])],
    "loop",
  ),
  def(
    "autoplay",
    "Toggle recommendations after the queue ends",
    [bool()],
    "autoplay",
  ),
  def("crossfade", "Set track boundary fade duration in seconds (0 disables)", [
    integer("seconds", "Fade seconds (0 to 15)", 0, 15),
  ]),
  def("fairqueue", "Toggle fair request ordering", [bool()]),
  def("equalizer", "Apply a preset or custom 15-band equalizer", [
    str("preset", "Built-in equalizer preset", false, Object.keys(EQ_PRESETS)),
    str(
      "bands",
      "15 comma-separated gains (-0.25 to 0.25)",
      false,
      undefined,
      220,
    ),
  ]),
  def("pitch", "Adjust pitch multiplier", [
    number("value", "Pitch multiplier", 0.5, 2),
  ]),
  def("speed", "Adjust speed multiplier", [
    number("value", "Speed multiplier", 0.5, 2),
  ]),
  def("rate", "Adjust playback rate multiplier", [
    number("value", "Rate multiplier", 0.5, 2),
  ]),
  ...names({
    bassboost: "Toggle bass boost",
    nightcore: "Toggle the nightcore preset",
    vaporwave: "Toggle the vaporwave preset",
    karaoke: "Toggle the karaoke effect",
    "8d": "Toggle the stereo rotation preset",
    normalize: "Toggle headroom gain normalization",
  }),
  def("fade", "Fade playback volume over an interval", [
    str("direction", "Fade direction", true, ["in", "out"]),
    integer("seconds", "Duration in seconds", 1, 30),
  ]),
  def(
    "favorite",
    "Save the current track, artist or album",
    [kind],
    "favorite",
  ),
  def("unfavorite", "Remove an entry from your favorites", [idx, kind]),
  def("favorites", "Browse favorites in your library", [page, kind]),
  def("lyrics", "Read authorized lyrics for the current track or a song", [
    page,
    str("artist", "Song artist", false),
    str("title", "Song title", false),
  ]),
  def("settings", "View server music settings", [], "settings"),
  def("support", "Find help from the server operator"),
  ...names({
    history: "Browse your listening history",
    toptracks: "See your most played tracks",
    topartists: "See your most played artists",
    listeningstats: "View listening totals",
  }).map((d) => ({ ...d, options: [period] })),
  ...names({
    recent: "Show recently played tracks",
    recommend: "Find a recommendation",
    discover: "Discover music from listening history",
    profile: "View your music profile",
    help: "Browse commands and examples",
    invite: "Invite the bot to a server",
    about: "Read about the music player",
    ping: "Show Discord gateway latency",
    uptime: "Show bot uptime",
    stats: "Show server player statistics",
    nodeinfo: "Check audio node availability",
    diagnostics: "Check guild voice and panel permissions",
    status: "Show service availability",
  }),
];

const groups: Record<
  string,
  { description: string; key?: LabelKey; commands: Spec[] }
> = {
  queue: {
    description: "Manage the server playback queue",
    key: "queue",
    commands: [
      def("view", "View or search queued tracks", [
        page,
        str("query", "Filter by artist or title", false),
      ]),
      def("add", "Append a music request", [query()]),
      def("remove", "Remove one track or a range", [
        idx,
        integer("end", "Final position, inclusive", 1, 100000, false),
      ]),
      def("move", "Move a queued track", [from, to]),
      def("swap", "Swap two positions", [from, to]),
      def("jump", "Play the selected queue position", [idx]),
      ...names({
        clear: "Remove queued tracks",
        shuffle: "Shuffle queued tracks",
        reverse: "Reverse the queue order",
        deduplicate: "Remove duplicate requests",
        undo: "Undo the latest queue edit",
        history: "View previously played tracks",
        export: "Export the queue as a private file",
      }),
      def("sort", "Sort queued tracks", [
        str("by", "Sort field", true, ["title", "artist", "duration"]),
      ]),
      def("save", "Save the queue into your library", [listName]),
      def("load", "Queue a saved playlist", [listName]),
      def("import", "Queue tracks from CSV, TXT or URLs", [
        urls(false),
        playlistFile,
      ]),
    ],
  },
  playlist: {
    description: "Manage and share personal playlists",
    commands: [
      def("create", "Create an empty personal playlist", [listName]),
      def("delete", "Delete one of your playlists", [listName]),
      def("rename", "Rename your playlist", [
        listName,
        str("newname", "New playlist name", true, undefined, 100),
      ]),
      def("add", "Add a track or playlist of tracks", [listName, query()]),
      def("remove", "Remove a playlist entry", [listName, idx]),
      def("move", "Reorder a playlist entry", [listName, from, to]),
      def("play", "Queue a playlist", [listName]),
      def("list", "List your playlists", [page]),
      def("view", "View playlist contents", [listName, page]),
      def("import", "Import tracks from CSV, TXT or URLs", [
        listName,
        urls(false),
        playlistFile,
      ]),
      def("export", "Export a playlist as a private file", [listName]),
      def("share", "Get the sharing reference for a playlist", [listName]),
      def("privacy", "Change playlist visibility", [
        listName,
        bool("public", "Allow other users to view the playlist"),
      ]),
      def("shuffle", "Shuffle a playlist", [listName]),
    ],
  },
  filter: {
    description: "Manage audio processing",
    key: "filters",
    commands: [
      def("set", "Apply a combination of supported presets", [
        {
          type: O.String,
          name: "preset",
          description: "Comma-separated preset names",
          required: true,
          max_length: 240,
          autocomplete: true,
        },
      ]),
      def("reset", "Clear active audio filters"),
      def("list", "List supported audio filters and equalizer presets"),
    ],
  },
  prefix: {
    description: "Configure server command prefix and per-member no-prefix",
    commands: [
      def("view", "View server prefix, prefix mode, and your no-prefix status"),
      def("set", "Set this server's command prefix", [
        str(
          "value",
          "New prefix (1-10 non-whitespace characters)",
          true,
          undefined,
          10,
        ),
      ]),
      def("mode", "Enable or disable text prefix commands in this server", [
        bool("enabled", "Enable prefix mode in this server"),
      ]),
      def("reset", "Reset server prefix settings to defaults"),
      def("noprefix", "Manage or view per-member no-prefix access", [
        str("action", "No-prefix operation", true, [
          "add",
          "remove",
          "toggle",
          "status",
          "list",
          "clear",
        ]),
        memberOption(false),
      ]),
    ],
  },
  setup: {
    description: "Configure this server's music player",
    key: "settings",
    commands: [
      def("panel", "Configure automatic panel pinning", [
        bool("pin", "Pin the authoritative panel"),
      ]),
      def("dj", "Set, add or remove a DJ role", [
        role,
        str("mode", "How to update DJ roles", false, ["set", "add", "remove"]),
      ]),
      def("channel", "Set a fallback text channel", [
        {
          type: O.Channel,
          name: "channel",
          description: "Server text channel",
          channel_types: [0],
          required: true,
        },
      ]),
      def("volume", "Set the default player volume", [
        integer("value", "Default volume percent", 0, 100),
      ]),
      def("autoplay", "Set default autoplay", [bool()]),
      def("language", "Set the panel language", [
        str("locale", "Language code", true, [
          "en",
          "hi",
          "es",
          "fr",
          "de",
          "pt",
          "ja",
          "ko",
          "ar",
        ]),
      ]),
      def("permissions", "Grant or deny a role a music permission", [
        role,
        str("permission", "Music permission name", true, permissionKeys),
        bool("allow", "Grant this permission"),
      ]),
      def("sources", "Set search sources in priority order", [
        str("value", "Comma-separated source names"),
      ]),
      def("limits", "Set maximum queue length", [
        integer("value", "Tracks in queue"),
      ]),
      def("filters", "Set the default filter preset (or none)", [
        str("preset", "Default preset names or none"),
      ]),
      def("announce", "Toggle track change announcements", [bool()]),
      def("247", "Keep the bot connected while idle", [bool()]),
      def("reset", "Restore default guild settings", [confirm]),
      def("cooldown", "Set the command cooldown", [
        integer("seconds", "Cooldown seconds", 0, 60),
      ]),
      def("idle", "Set the idle disconnect timeout", [
        integer("seconds", "Idle seconds", 10, 86400),
      ]),
      def("threshold", "Set the vote skip threshold", [
        integer("value", "Percent of listeners", 1, 100),
      ]),
      def("explicit", "Allow tracks with explicit content", [bool()]),
      def("advanced", "Update an advanced player setting", [
        str("key", "Setting key", true, advancedKeys),
        str("value", "New setting value"),
      ]),
    ],
  },
  privacy: {
    description: "Manage your listening data",
    commands: [
      ...names({
        view: "Read the data and retention policy",
        optout: "Turn off personal listening history",
        optin: "Turn on personal listening history",
        export: "Download your personal music data",
      }),
      def("language", "Set your preferred language", [
        str("locale", "Language code", true, [
          "en",
          "hi",
          "es",
          "fr",
          "de",
          "pt",
          "ja",
          "ko",
          "ar",
        ]),
      ]),
      def("delete", "Delete your personal music data", [confirm]),
    ],
  },
  spotify: {
    description: "Link or manage your personal Spotify authorization",
    commands: [
      def(
        "connect",
        "Link your Spotify account via OAuth for personal playlists",
      ),
      def("status", "Check your linked Spotify status and API support"),
      def(
        "disconnect",
        "Unlink your Spotify account and delete encrypted tokens",
      ),
    ],
  },
  dev: {
    description: "Operator tools",
    commands: [
      ...names({
        health: "Check worker health",
        nodes: "Inspect audio node health",
        cache: "Inspect cache information",
        metrics: "Inspect service metrics",
        reload: "Reload runtime configuration or caches",
      }),
      def("drain", "Route players away from an audio node", [
        str("node", "Configured node name"),
        bool(),
      ]),
      def("maintenance", "Change service maintenance mode", [bool()]),
      def("shutdown", "Shut down this worker", [confirm]),
    ],
  },
};

export const commandPaths = [
  ...rootCommands.map((cmd) => cmd.name),
  ...Object.entries(groups).flatMap(([group, spec]) =>
    spec.commands.map((cmd) => group + " " + cmd.name),
  ),
];

function fields(cmd: Spec) {
  return {
    name: cmd.name,
    description: cmd.description,
    ...(cmd.key ? { description_localizations: descriptions(cmd.key) } : {}),
    options: cmd.options ?? [],
  };
}

export const commandData: RESTPostAPIChatInputApplicationCommandsJSONBody[] = [
  ...rootCommands.map(fields),
  ...Object.entries(groups).map(([name, spec]) => ({
    name,
    description: spec.description,
    ...(spec.key ? { description_localizations: descriptions(spec.key) } : {}),
    options: spec.commands.map(
      (cmd): APIApplicationCommandSubcommandOption => ({
        type: O.Subcommand,
        ...fields(cmd),
      }),
    ),
  })),
];

export async function registerCommands(
  token: string,
  applicationId: string,
  guildId?: string,
) {
  const rest = new REST({ version: "10" }).setToken(token);
  await rest.put(
    guildId
      ? Routes.applicationGuildCommands(applicationId, guildId)
      : Routes.applicationCommands(applicationId),
    {
      body: guildId
        ? commandData
        : commandData.map((command) => ({
            ...command,
            contexts: [0],
            integration_types: [0],
          })),
    },
  );
}
