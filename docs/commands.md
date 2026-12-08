# Command Reference

Rainfall Music registers Discord slash commands as the primary interface, and supports per-server prefix commands and per-member no-prefix access via `/prefix` (`PREFIX_MODE=true` default).

## Music Playback Commands

| Command                      | Description                                                 | Options                                                                      |
| ---------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `/play`                      | Play a track, playlist, URL, or attached audio file         | `query` (autocomplete), `attachment` (MP3/WAV/FLAC/OGG/AAC/M4A up to 24 MiB) |
| `/search`                    | Search configured sources and select from a dropdown        | `query` (autocomplete)                                                       |
| `/playnext`                  | Insert track(s) at the head of the queue                    | `query`                                                                      |
| `/radio`                     | Play an approved live stream or radio playlist URL          | `query`                                                                      |
| `/pause`                     | Pause playback                                              | —                                                                            |
| `/resume`                    | Resume paused playback                                      | —                                                                            |
| `/stop`                      | Stop playback and clear the queue (stays in VC)             | —                                                                            |
| `/skip`                      | Skip to the next track                                      | —                                                                            |
| `/previous`                  | Play the previously played track from history               | —                                                                            |
| `/restart` / `/replay`       | Restart the current track from `0:00`                       | —                                                                            |
| `/seek`                      | Seek to an absolute timestamp                               | `seconds` (`0–604800`)                                                       |
| `/forward`                   | Seek forward                                                | `seconds` (`0–604800`)                                                       |
| `/rewind`                    | Seek backward                                               | `seconds` (`0–604800`)                                                       |
| `/nowplaying`                | Show current track, artist, and elapsed time                | —                                                                            |
| `/volume`                    | Set player volume                                           | `value` (`0–100`)                                                            |
| `/mute` / `/unmute`          | Mute or unmute output without altering volume level         | —                                                                            |
| `/join` / `/leave` / `/move` | Join caller's VC, disconnect, or move player to caller's VC | —                                                                            |

## Queue Commands

| Command              | Description                                               | Options                             |
| -------------------- | --------------------------------------------------------- | ----------------------------------- |
| `/queue view`        | Paginate or filter queued tracks with total duration      | `page`, `query`                     |
| `/queue add`         | Append tracks to the queue                                | `query`                             |
| `/queue remove`      | Remove one track or an inclusive range                    | `index`, `end` (optional)           |
| `/queue move`        | Move a track from one position to another                 | `from`, `to`                        |
| `/queue swap`        | Swap two queue positions                                  | `from`, `to`                        |
| `/queue jump`        | Skip directly to a queued track                           | `index`                             |
| `/queue clear`       | Remove all queued tracks                                  | —                                   |
| `/queue shuffle`     | Cryptographically shuffle queued tracks                   | —                                   |
| `/queue reverse`     | Reverse queue order                                       | —                                   |
| `/queue sort`        | Sort queue by field                                       | `by`: `title`, `artist`, `duration` |
| `/queue deduplicate` | Remove duplicate tracks (ISRC or normalized artist+title) | —                                   |
| `/queue save`        | Save current queue as a personal playlist                 | `name`                              |
| `/queue load`        | Queue a saved or shared public playlist                   | `name`                              |
| `/queue import`      | Import newline-separated URLs/queries or JSON export      | `urls`                              |
| `/queue export`      | Export queue as a private JSON attachment                 | —                                   |
| `/queue undo`        | Undo up to 5 recent queue edits                           | —                                   |
| `/queue history`     | Browse previously played tracks in this session           | `page`, `query`                     |

## Playback Mode Commands

| Command      | Description                                      | Options                                       |
| ------------ | ------------------------------------------------ | --------------------------------------------- |
| `/loop`      | Set repeat mode                                  | `mode`: `off`, `track`, `queue`               |
| `/autoplay`  | Toggle automatic track recommendations           | `enabled`                                     |
| `/crossfade` | Set smooth boundary fade duration (`0` disables) | `seconds` (`0–15`)                            |
| `/fade`      | Fade current track volume in or out              | `direction`: `in` / `out`, `seconds` (`1–30`) |
| `/fairqueue` | Toggle round-robin requester fairness            | `enabled`                                     |
| `/voteskip`  | Cast a vote to skip the current track            | —                                             |

## Audio & Equalizer Commands

| Command                                                                   | Description                                        | Options                                                                                                           |
| ------------------------------------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `/filter set`                                                             | Apply one or more compatible presets               | `preset` (comma-separated, autocomplete)                                                                          |
| `/filter reset`                                                           | Clear all active audio filters                     | —                                                                                                                 |
| `/filter list`                                                            | List all available filters and EQ presets          | —                                                                                                                 |
| `/equalizer`                                                              | Apply a built-in EQ preset or custom 15-band gains | `preset` (`flat`, `bass`, `treble`, `pop`, `rock`, `jazz`, `electronic`, `classical`, `vocal`, `soft`) or `bands` |
| `/bassboost`, `/nightcore`, `/vaporwave`, `/karaoke`, `/8d`, `/normalize` | Toggle individual effects                          | —                                                                                                                 |
| `/pitch`, `/speed`, `/rate`                                               | Adjust timescale multipliers                       | `value` (`0.5–2.0`)                                                                                               |

## Playlists, Personal Library & Lyrics

| Command                                                                                                          | Description                                                                                  |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `/playlist create\|delete\|rename\|add\|remove\|move\|play\|list\|view\|import\|export\|share\|privacy\|shuffle` | Full personal & shareable playlist management                                                |
| `/favorite`, `/unfavorite`, `/favorites`                                                                         | Save, remove, and browse favorite `track`, `artist`, or `album` items                        |
| `/history`, `/recent`                                                                                            | Browse your recorded playback history                                                        |
| `/toptracks`, `/topartists`, `/listeningstats`, `/profile`                                                       | Personal listening totals and breakdowns (`period`: `day`, `week`, `month`, `year`)          |
| `/recommend`, `/discover`                                                                                        | Get track recommendations from current session or listening history                          |
| `/lyrics`                                                                                                        | Read attributed lyrics (`page`, optional `artist` and `title`)                               |
| `/privacy view\|optin\|optout\|export\|delete\|language`                                                         | Control history collection, language preference, JSON export, and full account data deletion |

## Server Administration & Utility Commands

| Command                                                                                                                                                             | Description                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `/settings`                                                                                                                                                         | View current server music settings                                             |
| `/prefix view\|set\|mode\|reset\|noprefix`                                                                                                                          | View/change server prefix, toggle prefix mode, and manage per-member no-prefix |
| `/setup panel\|dj\|channel\|volume\|autoplay\|language\|permissions\|sources\|limits\|filters\|announce\|247\|cooldown\|idle\|threshold\|explicit\|advanced\|reset` | Configure all server-level behaviors                                           |
| `/help`, `/ping`, `/stats`, `/uptime`, `/invite`, `/support`, `/about`, `/nodeinfo`, `/diagnostics`, `/status`                                                      | Diagnostics, anonymized engine status, invite link, and help                   |
| `/dev health\|nodes\|cache\|metrics\|reload\|drain\|maintenance\|shutdown`                                                                                          | Operator-only commands restricted to `OWNER_IDS`                               |

> Public `/status`, `/nodeinfo`, and `/stats` commands report anonymized slot availability (`Audio Engine #1`, online/recovering counts, player count, latency) without exposing internal node names, regions, host addresses, or secrets.

## Prefix Mode & Per-Member No-Prefix Commands

When `PREFIX_MODE=true` (requires Discord's `Message Content` intent), each server can use custom text prefixes (`PREFIX`, default `!`), toggle prefix mode on/off, `@mention` the bot, or grant per-member no-prefix access via `/prefix`:

- `/prefix view`: Show server prefix, prefix mode status, and your no-prefix status (text alias: `!prefix`).
- `/prefix set value:<prefix>`: Set server command prefix (`1–10` non-whitespace chars; cannot start with `/` or contain `@`; text: `!prefix set ?` or `!setprefix ?`).
- `/prefix mode enabled:<true|false>`: Enable or disable prefix & no-prefix text commands in the server (`!prefix mode off`).
- `/prefix reset`: Restore the server prefix and mode to deployment defaults (`!prefix reset`).
- `/prefix noprefix action:<add|remove|toggle|status|list|clear> [member]`: View your own status, or manage self/member access when granted `Manage Server` or explicit `noprefix` role override (`!prefix noprefix add @Member`, `!noprefix status`, `!noprefix toggle`).

Supported text commands and shortcuts (work with server prefix, `@Bot`, or directly without a prefix for enabled members):

- `play` (`p`, optional audio attachment), `playnext` (`pn`), `search`, `radio`, `skip` (`s`), `nowplaying` (`np`), `queue` (`q`, subcommands `view|add|remove|rm|jump|skipto|move|swap|clear|shuffle|reverse|deduplicate|undo|history`), `pause`, `resume`, `stop`, `previous` (`prev`), `restart`, `replay`, `volume` (`vol`), `mute`, `unmute`, `join`, `leave` (`dc`), `shuffle`, `clear`, `loop`, `autoplay`, `seek` (`seconds`, `mm:ss`, or `hh:mm:ss`), `forward`, `rewind`, `lyrics`, `voteskip`, `filters`, `settings`, `prefix` (`prefix np`), `noprefix`, `setprefix`, `help`, `ping`, `stats`, `uptime`.
