import { describe, it, expect } from "vitest";
import {
  initialState,
  position,
  transition,
  recommend,
  identity,
  type Track,
  type Action,
} from "../packages/engine/state.js";
import { audioFilters, FILTER_NAMES } from "../packages/engine/filters.js";

function track(title: string, user = "one"): Track {
  return {
    id: title,
    title,
    artist: "artist " + title,
    requestedBy: user,
    encoded: title,
    source: "local",
    durationMs: 20000,
    isStream: false,
    seekable: true,
  };
}
const start = (names = ["A", "B", "C", "D"]) =>
  transition(
    initialState(80, 0),
    { type: "add", tracks: names.map((n) => track(n)) },
    0,
  );
const titles = (q: Track[]) => q.map((t) => t.title);

describe("playback state and queue journal", () => {
  it("replays track and queue loops using fresh occurrence IDs and rejects late end events", () => {
    let s = transition(start(), { type: "loop", mode: "track" });
    const old = s.current!.id;
    s = transition(s, { type: "ended", trackId: old, reason: "finished" });
    expect(s.current!.title).toBe("A");
    expect(s.current!.id).not.toBe(old);
    expect(
      transition(s, { type: "ended", trackId: old, reason: "finished" }),
    ).toBe(s);
    s = transition(s, {
      type: "ended",
      trackId: s.current!.id,
      reason: "failed",
    });
    expect(s.current!.title).toBe("B");
    s = transition(transition(s, { type: "loop", mode: "queue" }), {
      type: "skip",
    });
    expect(titles(s.queue)).toEqual(["D", "B"]);
    expect(titles(s.history)).toEqual(["B", "A"]);
    expect(transition(s, { type: "previous" }).current?.title).toBe("B");
  });
  it("preserves playback time across pause, seek, tempo and persisted state", () => {
    let s = transition(start(), { type: "pause" }, 1000);
    expect(position(s, 9000)).toBe(1000);
    s = transition(s, { type: "resume" }, 2000);
    s = transition(s, { type: "tune", speed: 2 }, 3000);
    expect(position(s, 4000)).toBe(4000);
    s = transition(s, { type: "seek", value: 18500 }, 4000);
    expect(position(JSON.parse(JSON.stringify(s)), 6000)).toBe(20000);
    expect(transition(s, { type: "restart" }, 5000).positionMs).toBe(0);
    expect(() => transition(s, { type: "seek", value: -1 })).toThrow();
    expect(() =>
      transition(
        { ...s, current: { ...s.current!, isStream: true } },
        { type: "seek", value: 0 },
      ),
    ).toThrow();
    expect(position(initialState())).toBe(0);
  });
  it("runs every mutable queue operation without altering the input snapshot", () => {
    const s = start(),
      q = s.queue;
    const examples: [Action, string[]][] = [
      [{ type: "move", from: 2, to: 0 }, ["D", "B", "C"]],
      [{ type: "swap", from: 0, to: 2 }, ["D", "C", "B"]],
      [{ type: "reverse" }, ["D", "C", "B"]],
      [{ type: "clear" }, []],
      [{ type: "remove", index: 0, end: 1 }, ["D"]],
      [{ type: "add", tracks: [track("E")], next: true }, ["E", "B", "C", "D"]],
      [{ type: "deduplicate" }, ["B", "C", "D"]],
      [{ type: "sort", by: "duration" }, ["B", "C", "D"]],
      [{ type: "sort", by: "title" }, ["B", "C", "D"]],
      [{ type: "sort", by: "artist" }, ["B", "C", "D"]],
    ];
    for (const [a, expected] of examples) {
      const next = transition(s, a);
      expect(titles(next.queue)).toEqual(expected);
      expect(transition(next, { type: "undo" }).queue).toEqual(q);
    }
    expect(titles(transition(s, { type: "shuffle" }).queue).sort()).toEqual([
      "B",
      "C",
      "D",
    ]);
    expect(titles(q)).toEqual(["B", "C", "D"]);
    expect(transition(s, { type: "jump", index: 2 }).current?.title).toBe("D");
    expect(() => transition(s, { type: "remove", index: 0, end: 6 })).toThrow();
    expect(() => transition(s, { type: "remove", index: 2, end: 1 })).toThrow();
    expect(() => transition(s, { type: "undo" })).toThrow();
  });
  it("enforces fair turns, duplicate keys, explicit and request limits", () => {
    let s = transition(start(["A"]), { type: "fair", enabled: true });
    s = transition(s, {
      type: "add",
      tracks: [
        track("A"),
        track("2", "two"),
        track("3", "two"),
        track("4", "three"),
      ],
    });
    expect(titles(s.queue)).toEqual(["2", "4", "A", "3"]);
    s = transition(s, { type: "deduplicate" });
    expect(titles(s.queue)).toEqual(["2", "4", "3"]);
    expect(() =>
      transition(s, { type: "add", tracks: [track("new", "two")] }, 0, {
        maxPerUser: 2,
      }),
    ).toThrow();
    expect(() =>
      transition(s, { type: "add", tracks: [track("new")] }, 0, {
        maxQueue: 3,
      }),
    ).toThrow();
    expect(() =>
      transition(s, { type: "add", tracks: [track("new")] }, 0, {
        allowExplicit: false,
      }),
    ).toThrow();
    expect(() =>
      transition(
        s,
        { type: "add", tracks: [{ ...track("ok"), explicit: false }] },
        0,
        { allowExplicit: false },
      ),
    ).not.toThrow();
    expect(() => transition(s, { type: "add", tracks: [] })).toThrow();
    expect(() =>
      transition(s, {
        type: "add",
        tracks: [{ ...track("bad"), encoded: "" }],
      }),
    ).toThrow();
  });
  it("resets inactive state, applies independent volume and mute, retains history", () => {
    let s = transition(start(), { type: "join", channelId: "vc" });
    s = transition(s, { type: "mute" });
    expect(s.volume).toBe(80);
    expect(s.muted).toBe(true);
    s = transition(s, { type: "volume", value: 20 });
    expect(transition(s, { type: "unmute" }).muted).toBe(false);
    expect(() =>
      transition(s, { type: "volume", value: 100 }, 0, { maxVolume: 50 }),
    ).toThrow();
    s = transition(s, { type: "autoplay", enabled: true });
    expect(s.autoplay).toBe(true);
    s = transition(s, { type: "stop" });
    expect(s.current).toBeNull();
    expect(s.voiceChannelId).toBe("vc");
    s = transition(s, { type: "leave" });
    expect(s.voiceChannelId).toBeNull();
    expect(s.current).toBeNull();
    expect(s.queue).toEqual([]);
    expect(s.history).toHaveLength(1);
    const active = transition(
      transition(initialState(80, 0), { type: "join", channelId: "vc-1" }),
      { type: "add", tracks: [track("song-1"), track("song-2")] },
      0,
    );
    expect(active.queue).toHaveLength(1);
    const afterLeave = transition(active, { type: "leave" });
    expect(afterLeave.voiceChannelId).toBeNull();
    expect(afterLeave.current).toBeNull();
    expect(afterLeave.queue).toEqual([]);
    expect(() => transition(s, { type: "pause" })).toThrow();
    expect(() => transition(initialState(), { type: "previous" })).toThrow();
    expect(transition(start(["one"]), { type: "skip" }).current).toBe(null);
  });
  it("keeps queue, history and undo bounded during large repeated edits", () => {
    let s = start(Array.from({ length: 490 }, (_, i) => String(i)));
    for (let i = 0; i < 300; i++) s = transition(s, { type: "reverse" });
    expect(s.undo).toHaveLength(5);
    for (let i = 0; i < 150; i++) s = transition(s, { type: "skip" });
    expect(s.history).toHaveLength(100);
    expect(s.undo).toHaveLength(0);
  });
});
describe("effects and recommendations", () => {
  it("produces bounded native filter objects for every advertised preset and validates tuning", () => {
    const s = start();
    for (const name of FILTER_NAMES)
      expect(
        Object.keys(
          audioFilters(transition(s, { type: "filters", names: [name] })),
        ).length,
      ).toBeGreaterThan(0);
    let t = transition(s, {
      type: "tune",
      speed: 1.5,
      pitch: 1.1,
      rate: 1.2,
      equalizer: Array(15).fill(0.15),
    });
    t = transition(t, {
      type: "filters",
      names: ["bassboost", "treble", "8d"],
    });
    const f = audioFilters(t);
    expect(f.equalizer?.every((b) => b.gain <= 0.25)).toBe(true);
    expect(f.volume).toBeLessThan(1);
    expect(f.timescale?.speed).toBe(1.5);
    expect(f.rotation).toBeDefined();
    expect(audioFilters(transition(t, { type: "filters", names: [] }))).toEqual(
      {},
    );
    expect(() =>
      transition(s, { type: "filters", names: ["nightcore", "vaporwave"] }),
    ).toThrow();
    expect(() => transition(s, { type: "filters", names: ["bad"] })).toThrow();
    expect(() => transition(s, { type: "tune", equalizer: [1] })).toThrow();
    expect(() => transition(s, { type: "tune", speed: 5 })).toThrow();
  });
  it("excludes previous, queued and overplayed artists", () => {
    const a = track("A"),
      b = track("B"),
      c = track("C"),
      d = { ...track("D"), artist: "other" };
    expect(identity({ ...a, isrc: "abc" })).toBe("ABC");
    expect(recommend(a, [a, b, c, d], [b], [c])).toEqual(d);
    expect(
      recommend(
        a,
        [{ ...b, artist: a.artist }],
        [
          { ...c, artist: a.artist },
          { ...d, artist: a.artist },
        ],
      ),
    ).toBeNull();
  });
});
