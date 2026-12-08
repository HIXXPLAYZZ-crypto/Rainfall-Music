import type { ImportProgress, PlayerState } from "../engine/index.js";
export type Args = Record<string, string | number | boolean>;
export interface Actor {
  id: string;
  voiceChannelId: string | null;
  roles: string[];
  admin: boolean;
  manageGuild: boolean;
  visibleVoiceIds?: string[];
  listeners?: number;
}
export const permissionKeys = [
  "play",
  "skip",
  "stop",
  "pause",
  "volume",
  "filters",
  "queue",
  "move",
  "settings",
  "playlist",
  "stay247",
  "noprefix",
] as const;
export type Permission = (typeof permissionKeys)[number];
export interface Settings {
  fallbackChannelId: string | null;
  pinPanel: boolean;
  panelRefreshSeconds: number;
  idleSeconds: number;
  emptySeconds: number;
  stay247: boolean;
  language: string;
  djRoleIds: string[];
  managerRoleIds: string[];
  panelColor: number;
  defaultVolume: number;
  maxVolume: number;
  maxQueue: number;
  maxPerUser: number;
  maxPlaylist: number;
  defaultLoop: "off" | "track" | "queue";
  autoplay: boolean;
  fair: boolean;
  crossfadeSeconds: number;
  allowExplicit: boolean;
  filters: string[];
  searchSources: string[];
  cooldownSeconds: number;
  votePercent: number;
  announce: boolean;
  djOnly: boolean;
  restrictedChannels: string[];
  overrides: Record<string, Partial<Record<Permission, boolean>>>;
  logChannelId: string | null;
  prefix: string;
  prefixMode: boolean;
  noPrefixUserIds: string[];
}
export interface Snapshot {
  state: PlayerState;
  settings: Settings;
  revision: number;
}
export interface Result {
  message: string;
  data?: unknown;
}
export interface PanelRef {
  channelId: string;
  messageId: string;
}
export interface NodeView {
  name: string;
  online: boolean;
  players: number;
  region?: string;
  latencyMs?: number;
  draining?: boolean;
  circuitOpen?: boolean;
  cpuLoad?: number;
  memoryUsedRatio?: number;
}
export class PublicError extends Error {}
export interface SpotifyConnectPrompt {
  authorizeUrl: string;
  state: string;
  redirectUri: string;
}

export interface Platform {
  userLocale?(id: string): Promise<string | null>;
  warning?(guildId: string): string | null;
  importProgress?(guildId: string): ImportProgress | null;
  completeSpotifyOAuth?(params: {
    code: string;
    state: string;
    expectedUserId?: string;
  }): Promise<Result>;
  read(guildId: string): Promise<Snapshot>;
  execute(
    guildId: string,
    actor: Actor,
    command: string,
    args?: Args,
    requestId?: string,
  ): Promise<Result>;
  getPanel(guildId: string): Promise<PanelRef | null>;
  setPanel(guildId: string, ref: PanelRef | null): Promise<void>;
  activeGuilds(): Promise<string[]>;
  subscribe(fn: (guildId: string) => void): () => void;
  nodes(): NodeView[];
  voiceGone(guildId: string, expectedVoiceId: string): Promise<void>;
  voiceMoved(
    guildId: string,
    oldVoiceId: string,
    newVoiceId: string,
  ): Promise<void>;
  removeGuild(guildId: string): Promise<void>;
}
