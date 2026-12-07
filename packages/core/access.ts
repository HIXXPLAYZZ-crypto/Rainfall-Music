import {
  PublicError,
  type Settings,
  type Actor,
  type Args,
  type Permission,
} from "./contracts.js";
import type { PlayerState } from "../engine/index.js";
export function authorize(
  actor: Actor,
  command: string,
  s: Settings,
  state: PlayerState,
  owners: readonly string[],
  args?: Args,
) {
  if (command.startsWith("dev ")) {
    if (!owners.includes(actor.id))
      throw new PublicError("This control is restricted to bot operators.");
    return;
  }
  if (
    state.voiceChannelId &&
    actor.visibleVoiceIds &&
    !actor.visibleVoiceIds.includes(state.voiceChannelId) &&
    [
      "nowplaying",
      "stats",
      "queue view",
      "queue history",
      "queue export",
      "queue save",
      "favorite",
      "lyrics",
      "recommend",
      "discover",
    ].includes(command)
  ) {
    throw new PublicError("You need access to the active voice channel.");
  }
  const elevated =
    actor.admin ||
    actor.manageGuild ||
    actor.roles.some((r) => s.managerRoleIds.includes(r));
  const dj = elevated || actor.roles.some((r) => s.djRoleIds.includes(r));
  const grants = (p: Permission, defaultAllow: boolean) => {
    if (elevated) return true;
    const vals = actor.roles.map((r) => s.overrides[r]?.[p]);
    return !vals.includes(false) && (vals.includes(true) || defaultAllow);
  };
  if (command === "prefix view") return;
  if (command === "prefix noprefix") {
    const action = typeof args?.action === "string" ? args.action : "status";
    const target = typeof args?.member === "string" ? args.member : actor.id;
    if (action === "status" && target === actor.id) return;
    if (["add", "remove", "toggle"].includes(action) && target === actor.id) {
      if (!grants("settings", false) && !grants("noprefix", false))
        throw new PublicError("Manage Server permission is required.");
      return;
    }
    if (!grants("settings", false))
      throw new PublicError("Manage Server permission is required.");
    return;
  }
  if (command.startsWith("prefix ") || command.startsWith("setup ")) {
    if (!grants(command === "setup 247" ? "stay247" : "settings", false))
      throw new PublicError("Manage Server permission is required.");
    return;
  }
  if (command.startsWith("playlist ") && !grants("playlist", true))
    throw new PublicError("Playlist access is disabled for this role.");
  if (
    [
      "settings",
      "queue view",
      "queue history",
      "queue export",
      "filter list",
      "nowplaying",
      "history",
      "recent",
      "profile",
      "toptracks",
      "topartists",
      "listeningstats",
      "favorites",
      "favorite",
      "unfavorite",
      "recommend",
      "discover",
      "lyrics",
      "search",
    ].includes(command) ||
    command.startsWith("privacy ") ||
    command === "queue save" ||
    (command.startsWith("playlist ") && command !== "playlist play")
  ) {
    return;
  }
  if (!actor.voiceChannelId)
    throw new PublicError("Join a voice channel first.");
  if (s.restrictedChannels.includes(actor.voiceChannelId))
    throw new PublicError("Music is disabled in this voice channel.");
  if (
    state.voiceChannelId &&
    state.voiceChannelId !== actor.voiceChannelId &&
    !(command === "move" && grants("move", dj))
  ) {
    throw new PublicError("Join the player's current voice channel.");
  }
  const group: Permission =
    command === "playnext"
      ? "queue"
      : command === "skip"
        ? "skip"
        : command === "move" || command === "leave"
          ? "move"
          : command === "stop"
            ? "stop"
            : [
                  "pause",
                  "resume",
                  "seek",
                  "forward",
                  "rewind",
                  "previous",
                  "restart",
                  "replay",
                ].includes(command)
              ? "pause"
              : ["mute", "unmute", "volume", "fade"].includes(command)
                ? "volume"
                : command.startsWith("filter") ||
                    [
                      "pitch",
                      "speed",
                      "rate",
                      "equalizer",
                      "bassboost",
                      "nightcore",
                      "vaporwave",
                      "karaoke",
                      "8d",
                      "normalize",
                    ].includes(command)
                  ? "filters"
                  : [
                        "play",
                        "playnext",
                        "join",
                        "voteskip",
                        "autoplay",
                        "loop",
                        "fairqueue",
                        "crossfade",
                        "radio",
                        "queue add",
                        "playlist play",
                      ].includes(command)
                    ? "play"
                    : "queue";
  const requester = state.current?.requestedBy === actor.id;
  const open =
    !s.djOnly &&
    (group === "play" ||
      ((group === "pause" || group === "skip") && requester) ||
      (!s.djRoleIds.length && actor.listeners === 1 && group !== "move") ||
      (!s.djRoleIds.length && actor.listeners === 1 && command === "leave"));
  if (!grants(group, dj || open)) {
    throw new PublicError(
      command === "skip"
        ? "A DJ or the requester can skip. Use /voteskip to vote."
        : "A DJ role is required for this control.",
    );
  }
}
