export interface DashboardOptions {
  origin: string;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  assetsDir: string;
  kv: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, ttlSeconds: number): Promise<void>;
    take(key: string): Promise<string | null>;
    del(key: string): Promise<void>;
  };
  spotifyCallback?: (params: {
    code: string;
    state: string;
  }) => Promise<{ message: string }>;
  log?: (event: string, requestId: string) => void;
}

export interface WebGuild {
  id: string;
  name: string;
}
export interface WebTrack {
  id: string;
  title: string;
  artist: string;
  source: string;
  durationMs: number;
  artwork: string | null;
  live: boolean;
}
export interface WebView {
  revision: number;
  current: WebTrack | null;
  queue: WebTrack[];
  queueOffset: number;
  queueSize: number;
  queueDurationMs?: number;
  history: WebTrack[];
  positionMs: number;
  sampledAt: number;
  speed: number;
  paused: boolean;
  volume: number;
  muted?: boolean;
  loop: string;
  autoplay: boolean;
  fair?: boolean;
  crossfadeSeconds?: number;
  filters: string[];
  tuning?: { pitch?: number; speed?: number; rate?: number };
  voice: string | null;
  inVoice: boolean;
  canManage: boolean;
  operator: boolean;
  settings: {
    volume: number;
    maxVolume?: number;
    maxQueue: number;
    djRoles: string[];
    language: string;
    autoplay?: boolean;
    allowExplicit?: boolean;
    announce?: boolean;
    stay247?: boolean;
    djOnly?: boolean;
    fair?: boolean;
    cooldownSeconds?: number;
    idleSeconds?: number;
    votePercent?: number;
    crossfadeSeconds?: number;
    defaultLoop?: string;
    searchSources?: string[];
    prefix?: string;
    prefixMode?: boolean;
    noPrefixCount?: number;
    noPrefixUsers?: string[];
  };
}
export interface WebAction {
  command: string;
  args: Record<string, string | number | boolean>;
}
export interface DashboardPort {
  guilds(userId: string, oauthGuildIds: string[]): Promise<WebGuild[]>;
  view(userId: string, guildId: string, offset: number): Promise<WebView>;
  execute(
    userId: string,
    guildId: string,
    action: WebAction,
    requestId: string,
  ): Promise<{
    message: string;
    rows?: Record<string, string | number | boolean>[];
    download?: unknown;
  }>;
  subscribe(guildId: string, listener: () => void): () => void;
}
/** Only messages deliberately selected for display should cross the HTTP boundary. */
export class WebError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
