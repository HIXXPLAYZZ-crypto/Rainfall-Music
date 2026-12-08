import { createHash } from "node:crypto";
import {
  type Client,
  type Guild,
  type Message,
  type GuildTextBasedChannel,
  PermissionFlagsBits as P,
} from "discord.js";
import type {
  Platform,
  PanelRef,
  Snapshot,
} from "../../packages/core/contracts.js";
import { language } from "./locale.js";
import { renderPanel } from "./panel.js";

const sendPermissions = [P.ViewChannel, P.ReadMessageHistory, P.SendMessages];
function code(error: unknown) {
  return typeof error === "object" && error && "code" in error
    ? error.code
    : undefined;
}
function channelFor(guild: Guild, id: string | null) {
  if (!id) return;
  const ch = guild.channels.cache.get(id);
  if (
    ch?.isTextBased() &&
    ch.isSendable() &&
    guild.members.me &&
    ch.permissionsFor(guild.members.me)?.has(sendPermissions)
  )
    return ch;
}
async function existing(
  channel: GuildTextBasedChannel,
  ref: PanelRef,
): Promise<Message | null> {
  try {
    return await channel.messages.fetch(ref.messageId);
  } catch (e) {
    if (code(e) === 10008 || code(e) === 10003) return null;
    throw e;
  }
}
type Clock = { timer: NodeJS.Timeout; due: number; key: string };
type Job = {
  dirty: boolean;
  running?: Promise<void>;
  alarm?: NodeJS.Timeout;
  last: number;
  failures: number;
};

export class Panels {
  private jobs = new Map<string, Job>();
  private timers = new Map<string, Clock>();
  private refs = new Map<string, PanelRef>();
  private hashes = new Map<string, string>();
  private lastTrackIds = new Map<string, string | null>();
  private repostPending = new Set<string>();
  private closed = false;
  constructor(
    private readonly client: Client,
    private readonly platform: Platform,
    private readonly log: (scope: string, e: unknown) => void,
  ) {}
  isCurrent(guildId: string, messageId: string) {
    return this.refs.get(guildId)?.messageId === messageId;
  }
  tracksChannel(guildId: string, channelId: string) {
    if (this.refs.get(guildId)?.channelId === channelId) return true;
    const guild = this.client.guilds.cache.get(guildId);
    return guild?.members.me?.voice.channelId === channelId;
  }
  repost(guildId: string, delay = 700) {
    if (this.closed || !this.client.guilds.cache.has(guildId)) return;
    this.repostPending.add(guildId);
    this.schedule(guildId, delay);
  }
  schedule(guildId: string, delay = 0) {
    if (this.closed || !this.client.guilds.cache.has(guildId)) return;
    const job = this.jobs.get(guildId) ?? {
      dirty: false,
      last: 0,
      failures: 0,
    };
    this.jobs.set(guildId, job);
    job.dirty = true;
    if (job.running) return;
    // Event-driven changes supersede the low-frequency progress alarm.
    if (job.alarm) clearTimeout(job.alarm);
    const wait = Math.max(delay, job.last + 1500 - Date.now(), 0);
    job.alarm = setTimeout(() => {
      job.alarm = undefined;
      void this.refresh(guildId, false).catch((e) =>
        this.log("panel.refresh", e),
      );
    }, wait);
    job.alarm.unref();
  }
  async refresh(guildId: string, force = true): Promise<void> {
    if (this.closed || !this.client.guilds.cache.has(guildId)) return;
    const job = this.jobs.get(guildId) ?? {
      dirty: false,
      last: 0,
      failures: 0,
    };
    this.jobs.set(guildId, job);
    if (job.running) {
      job.dirty = true;
      return job.running;
    }
    if (job.alarm) clearTimeout(job.alarm);
    job.alarm = undefined;
    job.dirty = false;
    let next = 0;
    job.running = this.sync(guildId, force)
      .then((wait) => {
        next = wait;
        job.failures = 0;
      })
      .catch((e) => {
        next = Math.min(120000, 3000 * 2 ** Math.min(++job.failures, 5));
        throw e;
      })
      .finally(() => {
        job.running = undefined;
        job.last = Date.now();
        if (job.dirty || next > 0) this.schedule(guildId, job.dirty ? 0 : next);
        else if (!this.timers.has(guildId)) this.jobs.delete(guildId);
      });
    return job.running;
  }
  async deleted(guildId: string, id: string) {
    // The cached reference is populated on startup. Avoid reads for unrelated chat deletions.
    if (this.isCurrent(guildId, id)) {
      this.hashes.delete(guildId);
      this.schedule(guildId);
    }
  }
  private reconcileTimeout(guild: Guild, snap: Snapshot) {
    const state = snap.state,
      settings = snap.settings;
    const channel = state.voiceChannelId
      ? guild.channels.cache.get(state.voiceChannelId)
      : null;
    const empty =
      channel?.isVoiceBased() && channel.members.every((m) => m.user.bot);
    const kind =
      !settings.stay247 && state.voiceChannelId
        ? empty
          ? "empty"
          : !state.current
            ? "idle"
            : ""
        : "";
    const timeout =
      kind === "empty" ? settings.emptySeconds : settings.idleSeconds;
    const key = kind + ":" + state.voiceChannelId + ":" + timeout;
    const prior = this.timers.get(guild.id);
    if (prior?.key === key) return;
    if (prior) {
      clearTimeout(prior.timer);
      this.timers.delete(guild.id);
    }
    if (!kind || !state.voiceChannelId) return;
    const id = state.voiceChannelId;
    const timer = setTimeout(
      () => {
        this.timers.delete(guild.id);
        void (async () => {
          const live = await this.platform.read(guild.id);
          const ch = guild.channels.cache.get(id);
          if (
            live.state.voiceChannelId === id &&
            !live.settings.stay247 &&
            (kind === "idle"
              ? !live.state.current
              : ch?.isVoiceBased() && ch.members.every((m) => m.user.bot))
          ) {
            await this.platform.voiceGone(guild.id, id);
          }
        })().catch((e) => this.log("voice.timeout", e));
      },
      Math.max(1, timeout) * 1000,
    );
    timer.unref();
    this.timers.set(guild.id, { timer, due: Date.now() + timeout * 1000, key });
  }
  private async sync(guildId: string, force = false): Promise<number> {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild?.available) return 0;
    const [snap, old] = await Promise.all([
      this.platform.read(guildId),
      this.platform.getPanel(guildId),
    ]);
    if (old) this.refs.set(guildId, old);
    const pendingRepost = this.repostPending.delete(guildId);
    const { state, settings } = snap;
    const nextTrackId = state.current?.id ?? null;
    const hadPrevTrack = this.lastTrackIds.has(guildId);
    const prevTrackId = this.lastTrackIds.get(guildId) ?? null;
    this.lastTrackIds.set(guildId, nextTrackId);
    const songChanged =
      hadPrevTrack && prevTrackId !== null && prevTrackId !== nextTrackId;
    this.reconcileTimeout(guild, snap);
    if (!state.voiceChannelId && !old) return 0;
    const voice = channelFor(guild, state.voiceChannelId);
    const target = state.voiceChannelId
      ? (voice ?? channelFor(guild, settings.fallbackChannelId))
      : channelFor(guild, old?.channelId ?? null);
    if (!target) return 0;
    const botVoice = guild.members.me?.voice;
    const warnings = botVoice?.serverMute
      ? "Server muted"
      : botVoice?.suppress
        ? "Waiting for stage speaker permission"
        : (this.platform.warning?.(guildId) ?? undefined);
    const locale = language(settings.language, guild.preferredLocale);
    const fallback = Boolean(
      state.voiceChannelId && target.id !== state.voiceChannelId,
    );
    // A fallback text channel can have a wider audience. Keep track and requester
    // metadata inside the actual voice chat; fallback interactions reply privately.
    const display = fallback
      ? { ...snap, state: { ...state, current: null, queue: [], history: [] } }
      : snap;
    const payload = renderPanel(
      display,
      locale,
      {
        fallback,
        voice: Boolean(
          state.voiceChannelId && botVoice?.channelId === state.voiceChannelId,
        ),
        warning: warnings,
        importProgress: this.platform.importProgress?.(guildId) ?? undefined,
      },
      Date.now(),
      state,
    );
    const payloadHash = createHash("sha256")
      .update(
        JSON.stringify(
          payload.components.map((component) => component.toJSON()),
        ),
      )
      .digest("hex");
    let message =
      old?.channelId === target.id ? await existing(target, old) : null;
    if (message && message.author.id !== this.client.user?.id) message = null;
    const shouldRepost =
      Boolean(message) &&
      Boolean(state.voiceChannelId) &&
      !settings.pinPanel &&
      (pendingRepost || songChanged);
    let retired: Message | null = null;
    if (shouldRepost && message) {
      retired = message;
      message = null;
      this.hashes.delete(guildId);
    }
    if (message) {
      if (force || this.hashes.get(guildId) !== payloadHash) {
        try {
          await message.edit(payload);
          this.hashes.set(guildId, payloadHash);
        } catch (e) {
          if (code(e) === 10008) {
            message = null;
            this.hashes.delete(guildId);
          } else throw e;
        }
      }
    }
    if (!message && state.voiceChannelId) {
      // Discord deduplicates a retried create for this generation for its nonce window.
      const nonce = createHash("sha256")
        .update(guildId + "/" + target.id + "/" + (old?.messageId ?? "first"))
        .digest("hex")
        .slice(0, 24);
      message = await target.send({ ...payload, nonce, enforceNonce: true });
      this.hashes.set(guildId, payloadHash);
      const ref = { channelId: target.id, messageId: message.id };
      await this.platform.setPanel(guildId, ref);
      this.refs.set(guildId, ref);
      if (retired) {
        try {
          await retired.delete();
        } catch (e) {
          if (code(e) !== 10008) this.log("panel.retire", e);
        }
      } else if (old && old.channelId !== target.id) {
        const previous = channelFor(guild, old.channelId);
        if (previous) {
          const prior = await existing(previous, old).catch((e) => {
            this.log("panel.retire.fetch", e);
            return null;
          });
          if (prior?.author.id === this.client.user?.id)
            await prior?.delete().catch((e) => this.log("panel.retire", e));
        }
      }
    } else if (!message && old) {
      await this.platform.setPanel(guildId, null);
      this.refs.delete(guildId);
    }
    if (
      message &&
      settings.pinPanel !== message.pinned &&
      guild.members.me &&
      target.permissionsFor(guild.members.me)?.has(P.PinMessages)
    ) {
      await (settings.pinPanel ? message.pin() : message.unpin()).catch((e) =>
        this.log("panel.pin", e),
      );
    }
    return state.current && !state.paused
      ? Math.max(15, settings.panelRefreshSeconds) * 1000
      : 0;
  }
  forget(id: string) {
    const job = this.jobs.get(id),
      clock = this.timers.get(id);
    if (job?.alarm) clearTimeout(job.alarm);
    if (clock) clearTimeout(clock.timer);
    this.jobs.delete(id);
    this.timers.delete(id);
    this.refs.delete(id);
    this.hashes.delete(id);
    this.lastTrackIds.delete(id);
    this.repostPending.delete(id);
  }
  stop() {
    this.closed = true;
    for (const id of new Set([...this.jobs.keys(), ...this.timers.keys()]))
      this.forget(id);
  }
}
