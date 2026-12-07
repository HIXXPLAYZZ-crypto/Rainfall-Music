import { PrismaClient, Prisma } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { initialState, type PlayerState } from "../engine/index.js";
import {
  PublicError,
  type Snapshot,
  type Settings,
  type PanelRef,
} from "./contracts.js";
export type Tx = Prisma.TransactionClient;
export const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
export function dbClient(url: string) {
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString: url,
      max: 12,
      connectionTimeoutMillis: 4000,
      idleTimeoutMillis: 30000,
    }),
  });
}
export function fresh(s: Settings): PlayerState {
  return {
    ...initialState(s.defaultVolume),
    loop: s.defaultLoop,
    autoplay: s.autoplay,
    fair: s.fair,
    crossfadeSeconds: s.crossfadeSeconds,
    filters: [...s.filters],
  };
}
export class Store {
  private readonly knownGuilds = new Set<string>();
  constructor(
    readonly db: PrismaClient,
    readonly defaults: Settings,
  ) {}
  forgetGuild(id: string) {
    this.knownGuilds.delete(id);
  }
  async read(id: string, tx: Tx = this.db): Promise<Snapshot> {
    const r = await tx.guild.findUnique({
      where: { id },
      include: { settings: true, session: true },
    });
    if (r) this.knownGuilds.add(id);
    const rawSettings = r?.settings?.values as Partial<Settings> | undefined;
    const settings: Settings = {
      ...this.defaults,
      ...rawSettings,
      djRoleIds: [...(rawSettings?.djRoleIds ?? this.defaults.djRoleIds)],
      managerRoleIds: [
        ...(rawSettings?.managerRoleIds ?? this.defaults.managerRoleIds),
      ],
      filters: [...(rawSettings?.filters ?? this.defaults.filters)],
      searchSources: [
        ...(rawSettings?.searchSources ?? this.defaults.searchSources),
      ],
      restrictedChannels: [
        ...(rawSettings?.restrictedChannels ??
          this.defaults.restrictedChannels),
      ],
      noPrefixUserIds: [
        ...(Array.isArray(rawSettings?.noPrefixUserIds)
          ? rawSettings.noPrefixUserIds
          : this.defaults.noPrefixUserIds),
      ],
    };
    const state = r?.session?.document as unknown as PlayerState | undefined;
    return {
      state: state ?? fresh(settings),
      settings,
      revision: r?.session?.revision ?? 0,
    };
  }
  transaction<T>(guild: string, fn: (tx: Tx) => Promise<T>, user?: string) {
    return this.db.$transaction(
      async (tx) => {
        if (user) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"guild:" + guild}, 0)), pg_advisory_xact_lock(hashtextextended(${"user:" + user}, 0))`;
        } else {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"guild:" + guild}, 0))`;
        }
        if (!this.knownGuilds.has(guild)) {
          await tx.guild.upsert({
            where: { id: guild },
            create: { id: guild },
            update: {},
          });
        }
        const out = await fn(tx);
        this.knownGuilds.add(guild);
        if (this.knownGuilds.size > 10000) this.knownGuilds.clear();
        return out;
      },
      { maxWait: 5000, timeout: 20000 },
    );
  }
  async persist(
    tx: Tx,
    id: string,
    state: PlayerState,
  ): Promise<number | undefined> {
    const fields = { document: json(state), active: !!state.voiceChannelId };
    const row = (await tx.playerSession.upsert({
      where: { guildId: id },
      create: { guildId: id, ...fields, revision: 1 },
      update: { ...fields, revision: { increment: 1 } },
      select: { revision: true },
    })) as { revision?: number } | undefined;
    return row?.revision;
  }
  async getPanel(guildId: string): Promise<PanelRef | null> {
    return this.db.controlPanel.findUnique({
      where: { guildId },
      select: { channelId: true, messageId: true },
    });
  }
  async setPanel(guildId: string, ref: PanelRef | null) {
    await this.transaction(guildId, async (tx) => {
      if (ref)
        await tx.controlPanel.upsert({
          where: { guildId },
          create: { guildId, ...ref },
          update: ref,
        });
      else await tx.controlPanel.deleteMany({ where: { guildId } });
    });
  }
  async activeGuilds() {
    return (
      await this.db.playerSession.findMany({
        where: { active: true },
        select: { guildId: true },
      })
    ).map((x) => x.guildId);
  }
  async receipt(tx: Tx, id?: string) {
    if (id) {
      const r = await tx.receipt.createMany({
        data: [{ id }],
        skipDuplicates: true,
      });
      if (!r.count)
        throw new PublicError("This interaction has already been handled.");
    }
  }
  async cleanup(days: number) {
    const cutoff = new Date(Date.now() - days * 86400000);
    await this.db.$transaction([
      this.db.listen.deleteMany({ where: { createdAt: { lt: cutoff } } }),
      this.db.auditLog.deleteMany({ where: { createdAt: { lt: cutoff } } }),
      this.db.receipt.deleteMany({
        where: { createdAt: { lt: new Date(Date.now() - 86400000) } },
      }),
      this.db.track.deleteMany({
        where: {
          entries: { none: {} },
          favorites: { none: {} },
          listens: { none: {} },
        },
      }),
    ]);
  }
}
