import {
  type Action,
  type PlayerState,
  position,
  type Track,
} from "../engine/state.js";
import { EQ_PRESETS, FILTER_NAMES } from "../engine/filters.js";
import { type Args, type Actor, PublicError } from "./contracts.js";
import { str, num, flag, one } from "./settings.js";
export function actions(
  cmd: string,
  a: Args,
  s: PlayerState,
  actor: Actor,
  tracks: Track[],
): Action[] {
  const action = (): Action => {
    switch (cmd) {
      case "join":
      case "move":
        return { type: "join", channelId: actor.voiceChannelId! };
      case "play":
      case "playnext":
      case "radio":
      case "queue add":
      case "queue import":
      case "playlist play":
      case "queue load":
        if (!tracks.length) throw new PublicError("No playable tracks found.");
        return { type: "add", tracks, next: cmd === "playnext" };
      case "leave":
      case "pause":
      case "resume":
      case "skip":
      case "stop":
      case "previous":
      case "restart":
      case "mute":
      case "unmute":
        return { type: cmd };
      case "replay":
        return { type: "restart" };
      case "volume":
        return { type: "volume", value: num(a, "value", 0, 100) };
      case "crossfade":
        return { type: "crossfade", seconds: num(a, "seconds", 0, 15) };
      case "seek":
      case "rewind":
      case "forward": {
        const seconds = num(a, "seconds", 0, 86400, false);
        const value =
          cmd === "seek"
            ? seconds * 1000
            : position(s) + (cmd === "rewind" ? -1 : 1) * seconds * 1000;
        return {
          type: "seek",
          value: Math.max(0, Math.min(value, s.current?.durationMs ?? 0)),
        };
      }
      case "loop":
        return {
          type: "loop",
          mode: one(a, "mode", ["off", "track", "queue"] as const),
        };
      case "fairqueue":
      case "autoplay":
        return {
          type: cmd === "fairqueue" ? "fair" : "autoplay",
          enabled: flag(a, "enabled"),
        };
      case "queue remove":
        return {
          type: "remove",
          index: num(a, "index", 1, 10000) - 1,
          end: a.end === undefined ? undefined : num(a, "end", 1, 10000) - 1,
        };
      case "queue move":
      case "queue swap":
        return {
          type: cmd === "queue move" ? "move" : "swap",
          from: num(a, "from", 1, 10000) - 1,
          to: num(a, "to", 1, 10000) - 1,
        };
      case "queue jump":
        return { type: "jump", index: num(a, "index", 1, 10000) - 1 };
      case "queue sort":
        return {
          type: "sort",
          by: one(a, "by", ["title", "artist", "duration"] as const),
        };
      case "queue clear":
      case "queue undo":
      case "queue reverse":
      case "queue deduplicate":
      case "queue shuffle":
        return {
          type: cmd.slice(6) as
            "clear" | "undo" | "reverse" | "deduplicate" | "shuffle",
        };
      case "filter reset":
        return { type: "filters", names: [] };
      case "filter set": {
        const names = str(a, "preset", 240)
          .split(",")
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean);
        if (!names.length || names.some((x) => !FILTER_NAMES.includes(x)))
          throw new PublicError("Unknown audio effect.");
        return { type: "filters", names };
      }
      case "bassboost":
      case "nightcore":
      case "vaporwave":
      case "8d":
      case "karaoke":
      case "normalize": {
        const name = cmd;
        const names = s.filters.includes(name)
          ? s.filters.filter((x) => x !== name)
          : [
              ...s.filters.filter(
                (x) =>
                  !(
                    [name, x].includes("nightcore") &&
                    [name, x].includes("vaporwave")
                  ),
              ),
              name,
            ];
        return { type: "filters", names };
      }
      case "equalizer": {
        if (typeof a.preset === "string") {
          const presetName = one(a, "preset", Object.keys(EQ_PRESETS));
          return { type: "tune", equalizer: [...EQ_PRESETS[presetName]!] };
        }
        const values = str(a, "bands", 220)
          .split(",")
          .map((x) => (x.trim() === "" ? NaN : Number(x)));
        return { type: "tune", equalizer: values };
      }
      case "pitch":
      case "speed":
      case "rate":
        return { type: "tune", [cmd]: num(a, "value", 0.5, 2, false) };
      default:
        throw new PublicError("Unknown player control.");
    }
  };
  const op = action();
  return op.type === "add" && !s.voiceChannelId
    ? [{ type: "join", channelId: actor.voiceChannelId! }, op]
    : [op];
}
