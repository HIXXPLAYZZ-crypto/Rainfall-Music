import { describe, it, expect } from "vitest";
import { defaults, configure } from "../packages/core/settings.js";
import { authorize } from "../packages/core/access.js";
import { initialState } from "../packages/engine/state.js";
import { configFrom } from "../packages/core/config.js";
import { actions } from "../packages/core/actions.js";
import { songKey, lyrics } from "../packages/core/lyrics.js";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const actor = {
  id: "10000000000000001",
  admin: false,
  manageGuild: false,
  roles: ["guest"],
  voiceChannelId: "101",
  listeners: 2,
};
describe("application permissions", () => {
  it("requires operator identity even for administrators", () => {
    expect(() =>
      authorize(
        { ...actor, admin: true },
        "dev shutdown",
        defaults,
        initialState(),
        [],
      ),
    ).toThrow(/operator/);
  });
  it("requires same voice even for server administrators", () => {
    expect(() =>
      authorize(
        { ...actor, admin: true },
        "skip",
        defaults,
        { ...initialState(), voiceChannelId: "102" },
        [],
      ),
    ).toThrow(/channel/);
  });
  it("honors explicit denies inherited through another role", () => {
    const s = {
      ...defaults,
      djRoleIds: ["dj"],
      overrides: { guest: { filters: false } },
    };
    expect(() =>
      authorize(
        { ...actor, roles: ["guest", "dj"] },
        "filter set",
        s,
        initialState(),
        [],
      ),
    ).toThrow(/DJ/);
  });
  it("accepts individual grants and keeps administrative settings guarded", () => {
    const s = { ...defaults, overrides: { guest: { volume: true } } };
    expect(() =>
      authorize(actor, "volume", s, initialState(), []),
    ).not.toThrow();
    expect(() =>
      authorize(actor, "setup volume", s, initialState(), []),
    ).toThrow();
  });
  it("rejects out-of-range and fractional indexes", () => {
    expect(() =>
      actions("queue jump", { index: 0.5 }, initialState(), actor, []),
    ).toThrow();
    expect(() =>
      configure(defaults, "limits", { value: 10001 }, defaults),
    ).toThrow();
  });
  it("validates required configuration and does not echo secret values", () => {
    expect(() => configFrom({ DISCORD_TOKEN: "private-value" })).toThrow(
      /DISCORD_APPLICATION_ID/,
    );
    expect(() => configFrom({ DISCORD_TOKEN: "private-value" })).not.toThrow(
      /private-value/,
    );
  });
  it("supports attributed synchronized lyrics from an operator catalog", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sonata-lyrics-"));
    try {
      await writeFile(
        join(dir, songKey("Artist", "Song") + ".json"),
        JSON.stringify({
          artist: "Artist",
          title: "Song",
          attribution: "Test author",
          lines: [
            { atMs: 0, text: "First line" },
            { atMs: 2000, text: "Second line" },
          ],
        }),
      );
      const mem = new Map<string, string>();
      const cache = {
        key: async (k: string) => mem.get(k) ?? null,
        put: async (k: string, v: string) => {
          mem.set(k, v);
        },
      };
      expect(
        (await lyrics("Artist", "Song", 0, 2500, { directory: dir, cache }))
          .message,
      ).toContain("Test author");
      await rm(join(dir, songKey("Artist", "Song") + ".json"));
      // Second call serves from cache and highlights active timestamp cleanly.
      expect(
        (await lyrics("Artist", "Song", 0, 2500, { directory: dir, cache }))
          .message,
      ).toContain("Second line");
      await expect(
        lyrics("Artist", "Other", 1, 0, { directory: dir }),
      ).rejects.toThrow(/lyrics/);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
