import { z } from "zod";
import {
  PublicError,
  permissionKeys,
  type Settings,
  type Args,
} from "./contracts.js";
export const locales = ["en", "hi", "es", "fr", "de", "pt", "ja", "ko", "ar"];
export const defaults: Settings = {
  fallbackChannelId: null,
  pinPanel: false,
  panelRefreshSeconds: 30,
  idleSeconds: 300,
  emptySeconds: 90,
  stay247: false,
  language: "en",
  djRoleIds: [],
  managerRoleIds: [],
  panelColor: 0x7bdcb5,
  defaultVolume: 65,
  maxVolume: 100,
  maxQueue: 1000,
  maxPerUser: 100,
  maxPlaylist: 500,
  defaultLoop: "off",
  autoplay: false,
  fair: false,
  crossfadeSeconds: 0,
  allowExplicit: true,
  filters: [],
  searchSources: ["soundcloud"],
  cooldownSeconds: 1,
  votePercent: 50,
  announce: false,
  djOnly: false,
  restrictedChannels: [],
  overrides: {},
  logChannelId: null,
  prefix: "!",
  prefixMode: true,
  noPrefixUserIds: [],
};
export function str(a: Args, key: string, max = 500) {
  const value = a[key];
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new PublicError("Enter a valid " + key + ".");
  return value.trim();
}
export function num(
  a: Args,
  key: string,
  min: number,
  max: number,
  integer = true,
) {
  const x = a[key];
  if (
    (typeof x !== "number" && typeof x !== "string") ||
    x === "" ||
    !Number.isFinite(Number(x)) ||
    Number(x) < min ||
    Number(x) > max ||
    (integer && !Number.isInteger(Number(x)))
  ) {
    throw new PublicError(
      key + " must be between " + min + " and " + max + ".",
    );
  }
  return Number(x);
}
export function flag(a: Args, key: string) {
  if (typeof a[key] !== "boolean")
    throw new PublicError("Choose true or false for " + key + ".");
  return a[key] as boolean;
}
export function one<T extends string>(
  a: Args,
  key: string,
  values: readonly T[],
): T {
  const v = str(a, key);
  if (!values.includes(v as T))
    throw new PublicError("Choose one of " + values.join(", ") + ".");
  return v as T;
}
export const snowflake = z.string().regex(/^\d{16,22}$/);
export function id(a: Args, key: string) {
  const v = str(a, key);
  if (!snowflake.safeParse(v).success)
    throw new PublicError("Choose a valid Discord " + key + ".");
  return v;
}
export function prefixValue(a: Args, key = "value") {
  const v = str(a, key, 10);
  if (
    /\s/.test(v) ||
    v.startsWith("/") ||
    v.includes("@") ||
    v.includes("<@")
  ) {
    throw new PublicError(
      "Prefix must be 1 to 10 non-whitespace characters, cannot contain @, and cannot start with /.",
    );
  }
  return v;
}
export function configure(
  s: Settings,
  command: string,
  a: Args,
  base: Settings,
): Settings {
  const p = { ...s };
  switch (command) {
    case "reset":
      if (!flag(a, "confirm"))
        throw new PublicError("Confirm the reset first.");
      return structuredClone(base);
    case "volume":
      p.defaultVolume = num(a, "value", 0, p.maxVolume);
      break;
    case "autoplay":
      p.autoplay = flag(a, "enabled");
      break;
    case "247":
      p.stay247 = flag(a, "enabled");
      break;
    case "language":
      p.language = one(a, "locale", locales);
      break;
    case "panel":
      p.pinPanel = a.pin === undefined ? s.pinPanel : flag(a, "pin");
      break;
    case "dj": {
      const mode =
        a.mode === undefined
          ? "set"
          : one(a, "mode", ["set", "add", "remove", "clear"] as const);
      if (mode === "clear") {
        p.djRoleIds = [];
      } else {
        const role = id(a, "role");
        if (mode === "add") p.djRoleIds = [...new Set([...s.djRoleIds, role])];
        else if (mode === "remove")
          p.djRoleIds = s.djRoleIds.filter((r) => r !== role);
        else p.djRoleIds = [role];
      }
      break;
    }
    case "channel":
      p.fallbackChannelId = id(a, "channel");
      break;
    case "limits":
      p.maxQueue = num(a, "value", 1, 10000);
      break;
    case "idle":
      p.idleSeconds = num(a, "seconds", 10, 86400);
      break;
    case "cooldown":
      p.cooldownSeconds = num(a, "seconds", 0, 60);
      break;
    case "threshold":
      p.votePercent = num(a, "value", 1, 100);
      break;
    case "explicit":
      p.allowExplicit = flag(a, "enabled");
      break;
    case "announce":
      p.announce = flag(a, "enabled");
      break;
    case "filters": {
      const raw = str(a, "preset", 240);
      p.filters =
        raw.toLowerCase() === "none"
          ? []
          : [
              ...new Set(
                raw
                  .split(",")
                  .map((x) => x.trim().toLowerCase())
                  .filter(Boolean),
              ),
            ];
      break;
    }
    case "advanced": {
      const key = str(a, "key", 50);
      const value = str(a, "value", 500);
      switch (key) {
        case "maxVolume":
          p.maxVolume = num({ value }, "value", 1, 100);
          p.defaultVolume = Math.min(p.defaultVolume, p.maxVolume);
          break;
        case "maxPerUser":
          p.maxPerUser = num({ value }, "value", 1, 10000);
          break;
        case "maxPlaylist":
          p.maxPlaylist = num({ value }, "value", 1, 2000);
          break;
        case "emptySeconds":
          p.emptySeconds = num({ value }, "value", 10, 86400);
          break;
        case "panelRefreshSeconds":
          p.panelRefreshSeconds = num({ value }, "value", 15, 300);
          break;
        case "crossfadeSeconds":
          p.crossfadeSeconds = num({ value }, "value", 0, 15);
          break;
        case "defaultLoop":
          p.defaultLoop = one({ value }, "value", [
            "off",
            "track",
            "queue",
          ] as const);
          break;
        case "djOnly":
        case "fair":
          p[key] = one({ value }, "value", ["true", "false"]) === "true";
          break;
        case "panelColor": {
          if (!/^#[0-9a-f]{6}$/i.test(value))
            throw new PublicError("Use a six-digit hex color.");
          p.panelColor = parseInt(value.slice(1), 16);
          break;
        }
        case "restrictedChannels":
        case "managerRoleIds":
        case "djRoleIds": {
          const ids =
            value === "none"
              ? []
              : [
                  ...new Set(
                    value.split(",").map((x) => id({ v: x.trim() }, "v")),
                  ),
                ];
          p[key] = ids;
          break;
        }
        case "logChannelId":
          p.logChannelId = value === "none" ? null : id({ value }, "value");
          break;
        default:
          throw new PublicError("Unknown advanced setting.");
      }
      break;
    }
    case "sources": {
      const sources = [
        ...new Set(
          str(a, "value", 100)
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean),
        ),
      ];
      if (
        !sources.length ||
        !sources.every((x) =>
          [
            "youtube",
            "ytmusic",
            "soundcloud",
            "spotify",
            "deezer",
            "jiosaavn",
          ].includes(x),
        )
      ) {
        throw new PublicError(
          "Use soundcloud, youtube, ytmusic, spotify, deezer or jiosaavn.",
        );
      }
      p.searchSources = sources;
      break;
    }
    case "permissions": {
      const role = id(a, "role");
      const perm = one(a, "permission", permissionKeys);
      p.overrides = {
        ...p.overrides,
        [role]: { ...p.overrides[role], [perm]: flag(a, "allow") },
      };
      break;
    }
    case "prefix":
      p.prefix = prefixValue(a, "value");
      break;
    case "prefixMode":
      p.prefixMode = flag(a, "enabled");
      break;
    case "prefixReset":
      p.prefix = base.prefix;
      p.prefixMode = base.prefixMode;
      break;
    default:
      throw new PublicError("Unknown server setting.");
  }
  return p;
}

export function configureNoPrefix(
  s: Settings,
  action: "add" | "remove" | "toggle" | "clear",
  memberId?: string,
): { settings: Settings; changed: boolean; enabled?: boolean; count: number } {
  const current = [...new Set(s.noPrefixUserIds ?? [])];
  if (action === "clear") {
    return {
      settings: { ...s, noPrefixUserIds: [] },
      changed: current.length > 0,
      count: current.length,
    };
  }
  const target = id({ member: memberId ?? "" }, "member");
  const exists = current.includes(target);
  const enable =
    action === "add" ? true : action === "remove" ? false : !exists;
  if (enable) {
    if (exists) {
      return {
        settings: { ...s, noPrefixUserIds: current },
        changed: false,
        enabled: true,
        count: current.length,
      };
    }
    if (current.length >= 500) {
      throw new PublicError("No-prefix member limit reached (500).");
    }
    const next = [...current, target];
    return {
      settings: { ...s, noPrefixUserIds: next },
      changed: true,
      enabled: true,
      count: next.length,
    };
  }
  const next = current.filter((u) => u !== target);
  return {
    settings: { ...s, noPrefixUserIds: next },
    changed: exists,
    enabled: false,
    count: next.length,
  };
}
