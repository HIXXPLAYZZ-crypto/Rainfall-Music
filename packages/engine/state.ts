import { randomInt, randomUUID } from "node:crypto";
import { FILTER_NAMES } from "./filters.js";

export interface Track {
  /** Unique request occurrence, independent of the provider's track identifier. */
  id: string;
  encoded: string;
  title: string;
  artist: string;
  album?: string;
  url?: string;
  artwork?: string;
  source: string;
  durationMs: number;
  isStream: boolean;
  seekable: boolean;
  requestedBy: string;
  explicit?: boolean;
  isrc?: string;
  genre?: string;
}

export interface Tuning {
  pitch?: number;
  speed?: number;
  rate?: number;
  equalizer?: number[];
  normalize?: boolean;
}

export interface PlayerState {
  current: Track | null;
  queue: Track[];
  history: Track[];
  positionMs: number;
  updatedAt: number;
  paused: boolean;
  volume: number;
  muted: boolean;
  loop: "off" | "track" | "queue";
  shuffle: boolean;
  autoplay: boolean;
  fair: boolean;
  crossfadeSeconds?: number;
  filters: string[];
  tuning: Tuning;
  voiceChannelId: string | null;
  seekRevision: number;
  undo: Track[][];
}

export type Action =
  | { type: "join"; channelId: string }
  | {
      type:
        | "leave"
        | "stop"
        | "previous"
        | "skip"
        | "restart"
        | "pause"
        | "resume"
        | "mute"
        | "unmute"
        | "clear"
        | "undo"
        | "shuffle"
        | "reverse"
        | "deduplicate";
    }
  | { type: "ended"; trackId: string; reason: "finished" | "failed" }
  | { type: "seek" | "volume"; value: number }
  | { type: "crossfade"; seconds: number }
  | { type: "loop"; mode: PlayerState["loop"] }
  | { type: "autoplay" | "fair"; enabled: boolean }
  | { type: "add"; tracks: Track[]; next?: boolean }
  | { type: "remove"; index: number; end?: number }
  | { type: "move" | "swap"; from: number; to: number }
  | { type: "jump"; index: number }
  | { type: "sort"; by: "title" | "artist" | "duration" }
  | { type: "filters"; names: string[] }
  | ({ type: "tune" } & Tuning);

export class PlayerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlayerError";
  }
}
export interface Limits {
  maxQueue?: number;
  maxPerUser?: number;
  maxVolume?: number;
  allowExplicit?: boolean;
}

export function initialState(volume = 70, now = Date.now()): PlayerState {
  return {
    current: null,
    queue: [],
    history: [],
    positionMs: 0,
    updatedAt: now,
    paused: false,
    volume: bounded(volume, 0, 100),
    muted: false,
    loop: "off",
    shuffle: false,
    autoplay: false,
    fair: false,
    filters: [],
    tuning: {},
    voiceChannelId: null,
    seekRevision: 0,
    undo: [],
  };
}

function bounded(n: number, min: number, max: number): number {
  if (!Number.isFinite(n) || n < min || n > max)
    throw new PlayerError(`Choose a value from ${min} to ${max}.`);
  return n;
}
function indexOfQueue(q: Track[], i: number) {
  if (!Number.isInteger(i) || i < 0 || i >= q.length)
    throw new PlayerError("That queue position no longer exists.");
  return i;
}
function requireCurrent(s: PlayerState): Track {
  if (!s.current) throw new PlayerError("Start a track first.");
  return s.current;
}
export function position(s: PlayerState, now = Date.now()): number {
  if (!s.current) return 0;
  const tempo =
    s.tuning.speed ??
    (s.filters.includes("nightcore")
      ? 1.18
      : s.filters.includes("vaporwave")
        ? 0.85
        : 1);
  const delta = s.paused
    ? 0
    : Math.max(0, now - s.updatedAt) * tempo * (s.tuning.rate ?? 1);
  return Math.floor(
    Math.min(
      s.current.durationMs > 0 ? s.current.durationMs : Infinity,
      s.positionMs + delta,
    ),
  );
}
export function queueDuration(queue: ReadonlyArray<Track>): {
  totalMs: number;
  liveCount: number;
} {
  let totalMs = 0;
  let liveCount = 0;
  for (const t of queue) {
    if (t.isStream) liveCount++;
    else totalMs += t.durationMs;
  }
  return { totalMs, liveCount };
}
export function identity(t: Track): string {
  return (
    t.isrc?.toUpperCase() ||
    (t.artist.trim() + "\n" + t.title.trim()).normalize("NFKC").toLowerCase()
  );
}

function shuffled<T>(list: T[]): T[] {
  const result = list.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}
/** Round-robin by requester, keeping each listener's order. */
function fairOrder(list: Track[], last?: string): Track[] {
  const groups = new Map<string, Track[]>();
  for (const track of list) {
    const group = groups.get(track.requestedBy);
    if (group) group.push(track);
    else groups.set(track.requestedBy, [track]);
  }
  const turns = [...groups.keys()].filter((id) => id !== last);
  if (last && groups.has(last)) turns.push(last);
  const result: Track[] = [];
  let remaining = turns;
  for (let i = 0; remaining.length; i++) {
    const next: string[] = [];
    for (const id of remaining) {
      const group = groups.get(id)!;
      result.push(group[i]!);
      if (i + 1 < group.length) next.push(id);
    }
    remaining = next;
  }
  return result;
}

function edit(s: PlayerState, queue: Track[], shuffle = false): PlayerState {
  // Bound the aggregate journal as well as the number of actions.
  const undo = [...s.undo, s.queue].slice(-5);
  let total = undo.reduce((n, q) => n + q.length, 0);
  while (total > 5000 && undo.length) total -= undo.shift()!.length;
  return { ...s, queue, undo, shuffle };
}

function start(
  s: PlayerState,
  next: Track | null,
  queue: Track[],
  now: number,
  history = s.history,
): PlayerState {
  return {
    ...s,
    current: next ? { ...next, id: randomUUID() } : null,
    queue,
    history,
    updatedAt: now,
    positionMs: 0,
    paused: false,
    undo: [],
    seekRevision: s.seekRevision + 1,
  };
}
function archive(s: PlayerState) {
  return s.current ? [s.current, ...s.history].slice(0, 100) : s.history;
}
function advance(
  s: PlayerState,
  now: number,
  natural: boolean,
  failed = false,
): PlayerState {
  requireCurrent(s);
  if (natural && !failed && s.loop === "track")
    return start(s, s.current, s.queue, now);
  const queue = s.queue.slice();
  if (!failed && s.loop === "queue") queue.push(s.current!);
  return start(s, queue.shift() ?? null, queue, now, archive(s));
}
function validateTrack(t: Track) {
  if (
    !t?.id ||
    typeof t.encoded !== "string" ||
    !t.encoded ||
    t.encoded.length > 65536 ||
    !t.title ||
    !t.requestedBy ||
    !Number.isFinite(t.durationMs) ||
    t.durationMs < 0
  )
    throw new PlayerError("This track could not be validated.");
}

export function transition(
  s: PlayerState,
  a: Action,
  now = Date.now(),
  limits: Limits = {},
): PlayerState {
  switch (a.type) {
    case "join":
      return { ...s, voiceChannelId: a.channelId };
    case "leave":
      return { ...start(s, null, [], now, archive(s)), voiceChannelId: null };
    case "stop":
      return start(s, null, [], now, archive(s));
    case "pause":
    case "resume":
      requireCurrent(s);
      return {
        ...s,
        positionMs: position(s, now),
        updatedAt: now,
        paused: a.type === "pause",
      };
    case "mute":
    case "unmute":
      return { ...s, muted: a.type === "mute" };
    case "volume":
      return {
        ...s,
        volume: Math.round(
          bounded(a.value, 0, Math.min(100, limits.maxVolume ?? 100)),
        ),
      };
    case "seek": {
      const t = requireCurrent(s);
      if (!t.seekable || t.isStream)
        throw new PlayerError("This stream cannot be sought.");
      return {
        ...s,
        positionMs: Math.floor(
          bounded(a.value, 0, Math.max(0, t.durationMs - 1)),
        ),
        updatedAt: now,
        seekRevision: s.seekRevision + 1,
      };
    }
    case "restart": {
      const t = requireCurrent(s);
      if (t.isStream)
        throw new PlayerError("Live streams cannot be restarted.");
      return {
        ...s,
        positionMs: 0,
        updatedAt: now,
        seekRevision: s.seekRevision + 1,
      };
    }
    case "previous": {
      if (!s.history.length)
        throw new PlayerError("There is no previous track.");
      const queue = s.current ? [s.current, ...s.queue] : s.queue;
      if (queue.length > (limits.maxQueue ?? 500))
        throw new PlayerError("Make room in the queue first.");
      return start(s, s.history[0]!, queue, now, s.history.slice(1));
    }
    case "skip":
      return advance(s, now, false);
    case "ended":
      return s.current?.id === a.trackId
        ? advance(s, now, true, a.reason === "failed")
        : s;
    case "loop":
      if (!["off", "track", "queue"].includes(a.mode))
        throw new PlayerError("Unknown repeat mode.");
      return { ...s, loop: a.mode };
    case "fair":
      return {
        ...edit(
          s,
          a.enabled ? fairOrder(s.queue, s.current?.requestedBy) : s.queue,
        ),
        fair: a.enabled,
      };
    case "autoplay":
      return { ...s, autoplay: a.enabled };
    case "crossfade":
      return { ...s, crossfadeSeconds: Math.round(bounded(a.seconds, 0, 15)) };
    case "add": {
      if (!a.tracks.length) throw new PlayerError("No playable tracks found.");
      const max = limits.maxQueue ?? 500;
      if (s.queue.length + a.tracks.length - (s.current ? 0 : 1) > max)
        throw new PlayerError("The queue limit would be exceeded.");
      const counts = new Map<string, number>();
      for (const t of s.queue)
        counts.set(t.requestedBy, (counts.get(t.requestedBy) ?? 0) + 1);
      for (const t of a.tracks) {
        validateTrack(t);
        if (limits.allowExplicit === false && t.explicit !== false)
          throw new PlayerError(
            "This server requires a confirmed clean track.",
          );
        const n = (counts.get(t.requestedBy) ?? 0) + 1;
        if (n > (limits.maxPerUser ?? max + 1))
          throw new PlayerError(
            "The per-user request limit would be exceeded.",
          );
        counts.set(t.requestedBy, n);
      }
      const added = a.tracks.map((t) => ({ ...t, id: randomUUID() }));
      let queue = a.next ? [...added, ...s.queue] : [...s.queue, ...added];
      if (s.fair && !a.next) queue = fairOrder(queue, s.current?.requestedBy);
      return s.current ? edit(s, queue) : start(s, queue.shift()!, queue, now);
    }
    case "clear":
      return edit(s, []);
    case "shuffle":
      return edit(s, shuffled(s.queue), true);
    case "reverse":
      return edit(s, s.queue.slice().reverse());
    case "sort":
      return edit(
        s,
        s.queue
          .slice()
          .sort((x, y) =>
            a.by === "duration"
              ? x.durationMs - y.durationMs
              : x[a.by].localeCompare(y[a.by]),
          ),
      );
    case "deduplicate": {
      const seen = new Set(s.current ? [identity(s.current)] : []);
      return edit(
        s,
        s.queue.filter((t) => {
          const key = identity(t);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }),
      );
    }
    case "remove": {
      const begin = indexOfQueue(s.queue, a.index),
        end = indexOfQueue(s.queue, a.end ?? begin);
      if (end < begin)
        throw new PlayerError("The range ends before it starts.");
      return edit(s, [...s.queue.slice(0, begin), ...s.queue.slice(end + 1)]);
    }
    case "move":
    case "swap": {
      const from = indexOfQueue(s.queue, a.from),
        to = indexOfQueue(s.queue, a.to),
        queue = s.queue.slice();
      if (a.type === "swap")
        [queue[to], queue[from]] = [queue[from]!, queue[to]!];
      else queue.splice(to, 0, queue.splice(from, 1)[0]!);
      return edit(s, queue);
    }
    case "jump": {
      const index = indexOfQueue(s.queue, a.index);
      return start(
        s,
        s.queue[index]!,
        s.queue.slice(index + 1),
        now,
        archive(s),
      );
    }
    case "undo": {
      const q = s.undo.at(-1);
      if (!q) throw new PlayerError("There is no queue edit to undo.");
      if (q.length > (limits.maxQueue ?? 500))
        throw new PlayerError("The saved queue exceeds the current limit.");
      return { ...s, queue: q, shuffle: false, undo: s.undo.slice(0, -1) };
    }
    case "filters": {
      const names = [...new Set(a.names)];
      if (names.some((name) => !FILTER_NAMES.includes(name)))
        throw new PlayerError("Unsupported audio filter.");
      if (names.includes("nightcore") && names.includes("vaporwave"))
        throw new PlayerError("Select only one timescale preset.");
      return {
        ...s,
        positionMs: position(s, now),
        updatedAt: now,
        filters: names,
        tuning: names.length ? s.tuning : {},
      };
    }
    case "tune": {
      const tuning = { ...s.tuning };
      for (const k of ["pitch", "speed", "rate"] as const)
        if (a[k] !== undefined) tuning[k] = bounded(a[k]!, 0.5, 2);
      if (a.normalize !== undefined) tuning.normalize = a.normalize;
      if (a.equalizer) {
        if (a.equalizer.length !== 15)
          throw new PlayerError(
            "Provide a gain for each of the 15 equalizer bands.",
          );
        tuning.equalizer = a.equalizer.map((g) => bounded(g, -0.25, 0.25));
      }
      return { ...s, tuning, positionMs: position(s, now), updatedAt: now };
    }
  }
}

export function recommend(
  seed: Track,
  candidates: Track[],
  recent: Track[],
  excluded: Track[] = [],
): Track | null {
  const omit = new Set([seed, ...recent, ...excluded].map(identity));
  const artists = new Map<string, number>();
  for (const t of [seed, ...recent.slice(0, 9)]) {
    const artist = t.artist.toLocaleLowerCase();
    artists.set(artist, (artists.get(artist) ?? 0) + 1);
  }
  return (
    candidates
      .map((track, i) => {
        const artist = track.artist.toLocaleLowerCase();
        const repetition = artists.get(artist) ?? 0;
        const score =
          (seed.genre && seed.genre === track.genre ? 5 : 0) +
          (artist === seed.artist.toLocaleLowerCase() ? 3 : 0) -
          repetition * 2;
        return { track, i, score, repetition };
      })
      .filter((x) => x.repetition < 3 && !omit.has(identity(x.track)))
      .sort((a, b) => b.score - a.score || a.i - b.i)[0]?.track ?? null
  );
}
