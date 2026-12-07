import { createHash, randomInt, randomUUID } from "node:crypto";
import { type Track, type PlayerState } from "../engine/state.js";
import { PublicError, type Args, type Result } from "./contracts.js";
import { str, num, flag, one, locales } from "./settings.js";
import { json, type Tx } from "./store.js";

export function publicTrack(t: Track) {
  let url: string | undefined;
  if (t.url && URL.canParse(t.url)) {
    const u = new URL(t.url);
    if (u.protocol === "https:" && !u.username && !u.password && !u.port) {
      if (!u.search) url = u.href;
      else if (
        ["www.youtube.com", "youtube.com", "music.youtube.com"].includes(
          u.hostname,
        ) &&
        u.pathname === "/watch" &&
        u.searchParams.get("v")
      ) {
        url =
          u.origin + "/watch?v=" + encodeURIComponent(u.searchParams.get("v")!);
      }
    }
  }
  return {
    title: t.title,
    artist: t.artist,
    album: t.album,
    source: t.source,
    durationMs: t.durationMs,
    url,
    isrc: t.isrc,
  };
}

const keyOf = (t: Track) =>
  createHash("sha256")
    .update(t.source + "\0" + t.encoded)
    .digest("hex");

export async function cacheTracks(tx: Tx, tracks: Track[]) {
  const unique = new Map(tracks.map((t) => [keyOf(t), t]));
  if (unique.size) {
    await tx.track.createMany({
      data: [...unique].map(([key, t]) => ({
        key,
        title: t.title,
        artist: t.artist,
        document: json({ ...t, id: "", requestedBy: "" }),
      })),
      skipDuplicates: true,
    });
  }
  return tracks.map(keyOf);
}

const stored = (v: unknown, id: string) => ({
  ...(v as Track),
  id: randomUUID(),
  requestedBy: id,
});

export async function ensureUser(tx: Tx, id: string) {
  return tx.user.upsert({ where: { id }, update: {}, create: { id } });
}

export async function recordListen(
  tx: Tx,
  guildId: string,
  t: Track,
  playedMs: number,
) {
  if (playedMs < 1000 || !/^\d{16,22}$/.test(t.requestedBy)) return;
  const user = await ensureUser(tx, t.requestedBy);
  if (!user.historyEnabled) return;
  const [trackKey] = await cacheTracks(tx, [t]);
  await tx.listen.create({
    data: {
      guildId,
      userId: user.id,
      trackKey,
      playedMs: Math.min(2147483647, Math.round(playedMs)),
    },
  });
}

export async function library(
  tx: Tx,
  userId: string,
  cmd: string,
  a: Args,
  state: PlayerState,
  limit: number,
  resolved: Track[],
): Promise<{ result: Result; play?: Track[] }> {
  const user = await ensureUser(tx, userId);
  const reply = (message: string, data?: unknown) => ({
    result: { message, data },
  });

  if (cmd.startsWith("privacy ")) {
    const op = cmd.slice(8);
    if (op === "language") {
      const locale = one(a, "locale", locales);
      await tx.user.update({ where: { id: userId }, data: { locale } });
      return reply("Language preference saved.");
    }
    if (op === "view")
      return reply(
        "Listening history is " +
          (user.historyEnabled ? "enabled." : "disabled."),
      );
    if (op === "optin" || op === "optout") {
      await tx.user.update({
        where: { id: userId },
        data: { historyEnabled: op === "optin" },
      });
      return reply("Listening preference saved.");
    }
    if (op === "delete") {
      if (!flag(a, "confirm")) throw new PublicError("Confirm deletion first.");
      await tx.auditLog.updateMany({
        where: { actorId: userId },
        data: { actorId: null },
      });
      await tx.user.delete({ where: { id: userId } });
      await tx.user.create({ data: { id: userId, historyEnabled: false } });
      return reply(
        "Personal playlists, favorites and listening history deleted. History collection is disabled.",
      );
    }
    if (op === "export") {
      const [f, p, h, interests] = await Promise.all([
        tx.favorite.findMany({ where: { userId }, include: { track: true } }),
        tx.playlist.findMany({
          where: { userId },
          include: {
            entries: { orderBy: { position: "asc" }, include: { track: true } },
          },
        }),
        tx.listen.findMany({
          where: { userId },
          include: { track: true },
          orderBy: { createdAt: "desc" },
        }),
        tx.interest.findMany({
          where: { userId },
          select: { kind: true, name: true },
        }),
      ]);
      return reply("Personal library export.", {
        historyEnabled: user.historyEnabled,
        locale: user.locale,
        interests,
        favorites: f.map((x) => publicTrack(stored(x.track.document, userId))),
        playlists: p.map((x) => ({
          name: x.name,
          public: x.public,
          tracks: x.entries.map((e) =>
            publicTrack(stored(e.track.document, userId)),
          ),
        })),
        history: h.map((x) => ({
          playedAt: x.createdAt,
          playedMs: x.playedMs,
          ...publicTrack(stored(x.track.document, userId)),
        })),
      });
    }
  }

  const category =
    a.kind === undefined
      ? "track"
      : one(a, "kind", ["track", "artist", "album"]);
  if (
    ["favorite", "favorites", "unfavorite"].includes(cmd) &&
    category !== "track"
  ) {
    if (cmd === "favorite") {
      const t = state.current;
      const name = t && (category === "artist" ? t.artist : t.album);
      if (!name)
        throw new PublicError("The current track has no matching metadata.");
      await tx.interest.upsert({
        where: { userId_kind_name: { userId, kind: category, name } },
        create: { userId, kind: category, name },
        update: {},
      });
      return reply("Saved " + name + ".");
    }
    const index =
      cmd === "unfavorite"
        ? num(a, "index", 1, 100000) - 1
        : (num({ page: a.page ?? 1 }, "page", 1, 10000) - 1) * 20;
    const rows = await tx.interest.findMany({
      where: { userId, kind: category },
      select: { name: true },
      orderBy: [{ createdAt: "desc" }, { name: "asc" }],
      skip: index,
      take: cmd === "unfavorite" ? 1 : 20,
    });
    if (cmd === "unfavorite") {
      if (!rows[0]) throw new PublicError("Favorite does not exist.");
      await tx.interest.delete({
        where: {
          userId_kind_name: { userId, kind: category, name: rows[0].name },
        },
      });
      return reply("Removed favorite.");
    }
    return reply(
      rows.map((v, i) => index + i + 1 + ". " + v.name).join("\n") ||
        "No favorites on this page.",
      rows,
    );
  }

  if (cmd === "favorite") {
    if (!state.current) throw new PublicError("Start a track first.");
    const [trackKey] = await cacheTracks(tx, [state.current]);
    await tx.favorite.upsert({
      where: { userId_trackKey: { userId, trackKey } },
      create: { userId, trackKey },
      update: {},
    });
    return reply("Saved " + state.current.title + " to your favorites.");
  }

  if (cmd === "unfavorite" || cmd === "favorites") {
    const index =
      cmd === "unfavorite"
        ? num(a, "index", 1, 100000) - 1
        : (num({ page: a.page ?? 1 }, "page", 1, 10000) - 1) * 20;
    const rows = await tx.favorite.findMany({
      where: { userId },
      include: { track: true },
      orderBy: [{ createdAt: "desc" }, { trackKey: "asc" }],
      skip: index,
      take: cmd === "unfavorite" ? 1 : 20,
    });
    if (cmd === "unfavorite") {
      if (!rows[0]) throw new PublicError("Favorite does not exist.");
      await tx.favorite.delete({
        where: { userId_trackKey: { userId, trackKey: rows[0].trackKey } },
      });
      return reply("Removed favorite.");
    }
    return reply(
      rows.length
        ? rows
            .map(
              (x, i) =>
                index + i + 1 + ". " + x.track.title + " — " + x.track.artist,
            )
            .join("\n")
        : "You have no favorite tracks yet.",
      rows.map((x) => publicTrack(stored(x.track.document, userId))),
    );
  }

  if (
    [
      "history",
      "recent",
      "listeningstats",
      "profile",
      "toptracks",
      "topartists",
    ].includes(cmd)
  ) {
    const duration =
      typeof a.period === "string"
        ? ({ day: 1, week: 7, month: 30, year: 365 }[a.period] ?? 365)
        : 365;
    const since = new Date(Date.now() - duration * 86400000);
    if (cmd === "history" || cmd === "recent") {
      const rows = await tx.listen.findMany({
        where: { userId, createdAt: { gte: since } },
        include: { track: true },
        orderBy: { createdAt: "desc" },
        take: 50,
      });
      return reply(
        rows.length
          ? rows.map((x) => x.track.title + " — " + x.track.artist).join("\n")
          : "No recorded plays yet.",
        rows.map((x) => ({
          title: x.track.title,
          artist: x.track.artist,
          listenedMs: x.playedMs,
          playedAt: x.createdAt.toISOString(),
        })),
      );
    }
    if (cmd === "topartists" || cmd === "toptracks") {
      const group = cmd === "topartists" ? "artist" : "title";
      const result = await tx.$queryRaw<
        { artist: string; title: string; plays: number; listenedMs: number }[]
      >`SELECT CASE WHEN ${group}='artist' THEN t.artist ELSE t.title END AS title, min(t.artist) AS artist, count(*)::int AS plays, sum(l."playedMs")::float8 AS "listenedMs" FROM "Listen" l JOIN "Track" t ON t.key=l."trackKey" WHERE l."userId"=${userId} AND l."createdAt">=${since} GROUP BY 1 ORDER BY plays DESC,title ASC LIMIT 25`;
      return reply(
        result.map((r) => r.title + " · " + r.plays + " plays").join("\n") ||
          "No recorded plays yet.",
        result,
      );
    }
    const stats = await tx.listen.aggregate({
      where: { userId, createdAt: { gte: since } },
      _count: true,
      _sum: { playedMs: true },
    });
    const mins = Math.round((stats._sum.playedMs ?? 0) / 60000);
    if (cmd === "profile") {
      const [favoritesCount, playlistsCount, interestsCount] =
        await Promise.all([
          tx.favorite.count({ where: { userId } }),
          tx.playlist.count({ where: { userId } }),
          tx.interest.count({ where: { userId } }),
        ]);
      const summary = [
        "Requests played · " + stats._count + " (" + mins + " minutes)",
        "Favorite tracks · " +
          favoritesCount +
          " · Saved artists/albums · " +
          interestsCount,
        "Playlists · " + playlistsCount,
        "History · " +
          (user.historyEnabled ? "Enabled" : "Disabled") +
          " · Language · " +
          (user.locale ?? "auto"),
      ].join("\n");
      return reply(summary, [
        {
          plays: stats._count,
          listenedMs: stats._sum.playedMs ?? 0,
          favorites: favoritesCount,
          playlists: playlistsCount,
          interests: interestsCount,
        },
      ]);
    }
    return reply(
      stats._count + " requests played · " + mins + " minutes of playback.",
      [{ plays: stats._count, listenedMs: stats._sum.playedMs ?? 0 }],
    );
  }

  const op =
    cmd === "queue save"
      ? "save"
      : cmd === "queue load"
        ? "play"
        : cmd.split(" ")[1];
  if (op === "list") {
    const rows = await tx.playlist.findMany({
      where: { userId },
      include: { _count: { select: { entries: true } } },
      orderBy: { name: "asc" },
      take: 20,
      skip: (num({ page: a.page ?? 1 }, "page", 1, 10000) - 1) * 20,
    });
    return reply(
      rows
        .map((x) => x.name + " · " + x._count.entries + " tracks")
        .join("\n") || "You have no playlists yet.",
      rows.map((x) => ({
        id: x.id,
        name: x.name,
        public: x.public,
        count: x._count.entries,
      })),
    );
  }
  const name = str(a, "name", 80);
  if (["create", "save", "import"].includes(op)) {
    if ((await tx.playlist.count({ where: { userId } })) >= 100)
      throw new PublicError("The limit is 100 playlists per user.");
    if (
      await tx.playlist.findUnique({ where: { userId_name: { userId, name } } })
    )
      throw new PublicError("You already have a playlist with that name.");
    const tracks =
      op === "save" ? state.queue : op === "import" ? resolved : [];
    if (tracks.length > limit)
      throw new PublicError("Playlist limit exceeded.");
    const row = await tx.playlist.create({ data: { name, userId } });
    await replaceEntries(tx, row.id, await cacheTracks(tx, tracks));
    return reply("Created " + name + " with " + tracks.length + " tracks.");
  }
  const row = await tx.playlist.findFirst({
    where: {
      OR: [
        { name, userId },
        { id: name, OR: [{ userId }, { public: true }] },
      ],
    },
    include: {
      entries: { orderBy: { position: "asc" }, include: { track: true } },
    },
  });
  if (!row) throw new PublicError("Playlist is unavailable.");
  const tracks = row.entries.map((x) => stored(x.track.document, userId));
  if (op === "play") {
    if (!tracks.length) throw new PublicError("Playlist is empty.");
    return {
      result: {
        message: "Added " + tracks.length + " tracks from " + row.name + ".",
      },
      play: tracks,
    };
  }
  if (op === "export")
    return reply("Playlist export.", tracks.map(publicTrack));
  if (op === "view") {
    const offset = (num({ page: a.page ?? 1 }, "page", 1, 10000) - 1) * 20;
    const list = tracks.slice(offset, offset + 20);
    return reply(
      list.map((x, i) => offset + i + 1 + ". " + x.title).join("\n") ||
        "No tracks on this page.",
      list.map(publicTrack),
    );
  }
  if (row.userId !== userId)
    throw new PublicError("Only the playlist owner can edit it.");
  if (op === "share" || op === "privacy") {
    const visible = op === "share" ? true : flag(a, "public");
    await tx.playlist.update({
      where: { id: row.id },
      data: { public: visible },
    });
    return reply(
      visible
        ? "Public playlist ID for view or play: " + row.id
        : "Playlist is private.",
    );
  }
  if (op === "rename") {
    const newname = str(a, "newname", 80);
    if (
      await tx.playlist.findUnique({
        where: { userId_name: { userId, name: newname } },
      })
    )
      throw new PublicError("This playlist name is in use.");
    await tx.playlist.update({
      where: { id: row.id },
      data: { name: newname },
    });
    return reply("Renamed playlist.");
  }
  if (op === "delete") {
    await tx.playlist.delete({ where: { id: row.id } });
    return reply("Deleted playlist.");
  }
  const keys = row.entries.map((x) => x.trackKey);
  if (op === "add") {
    if (keys.length + resolved.length > limit)
      throw new PublicError("Playlist limit exceeded.");
    keys.push(...(await cacheTracks(tx, resolved)));
  } else if (op === "remove")
    keys.splice(num(a, "index", 1, keys.length) - 1, 1);
  else if (op === "move") {
    const from = num(a, "from", 1, keys.length) - 1;
    const to = num(a, "to", 1, keys.length) - 1;
    keys.splice(to, 0, ...keys.splice(from, 1));
  } else if (op === "shuffle") {
    for (let i = keys.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [keys[i], keys[j]] = [keys[j]!, keys[i]!];
    }
  } else throw new PublicError("Unknown playlist operation.");
  await replaceEntries(tx, row.id, keys);
  return reply("Updated " + row.name + ".");
}

async function replaceEntries(tx: Tx, playlistId: string, keys: string[]) {
  await tx.playlistTrack.deleteMany({ where: { playlistId } });
  if (keys.length)
    await tx.playlistTrack.createMany({
      data: keys.map((trackKey, position) => ({
        trackKey,
        position,
        playlistId,
      })),
    });
}
