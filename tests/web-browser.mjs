// Run explicitly with tsx. Chromium drives the built React client and real HTTP
// handler. The in-process doubles replace Discord, Redis, and the music engine.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { createDashboard } from "../apps/api/server.ts";

const { chromium } = await import(
  process.env.SONATA_BROWSER_DRIVER || "playwright"
);
const port = Number(process.env.SONATA_TEST_PORT || 41927);
const origin = "http://127.0.0.1:" + port;
const id = "100000000000000001",
  guild = "100000000000000002";
const items = new Map();
const subscriptions = new Set();
const dispatched = [];
const song = (id, title, artist) => ({
  id,
  title,
  artist,
  source: "Bandcamp",
  durationMs: 213000,
  live: false,
  artwork: null,
});
const state = {
  revision: 1,
  current: song("a", "Evening Transit", "Studio ensemble"),
  queue: [
    song("b", "In the Garden", "Cloud study"),
    song("c", "After Hours", "Second room"),
  ],
  queueOffset: 0,
  queueSize: 2,
  history: [],
  positionMs: 18000,
  sampledAt: Date.now(),
  speed: 1,
  paused: false,
  volume: 70,
  loop: "off",
  autoplay: false,
  filters: [],
  voice: "Listening lounge",
  inVoice: true,
  canManage: true,
  operator: true,
  settings: { volume: 70, maxQueue: 250, djRoles: [], language: "en" },
};
const kv = {
  async get(k) {
    return items.get(k) ?? null;
  },
  async set(k, v) {
    items.set(k, v);
  },
  async del(k) {
    items.delete(k);
  },
  async take(k) {
    const v = items.get(k);
    items.delete(k);
    return v ?? null;
  },
};
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (url === "https://discord.com/api/oauth2/token")
    return Response.json({ access_token: randomUUID() });
  if (String(url).startsWith("https://discord.com/api/v10/users/@me/guilds?"))
    return Response.json([{ id: guild }]);
  if (url === "https://discord.com/api/v10/users/@me")
    return Response.json({ id, username: "Listener" });
  if (url === "https://discord.com/api/oauth2/token/revoke")
    return new Response();
  return originalFetch(url, init);
};
const server = createDashboard(
  {
    origin,
    clientId: id,
    clientSecret: randomUUID(),
    sessionSecret: randomUUID(),
    kv,
    assetsDir: resolve("dist/dashboard"),
  },
  {
    async guilds() {
      return [{ id: guild, name: "Record club" }];
    },
    async view() {
      return state;
    },
    subscribe(_id, fn) {
      subscriptions.add(fn);
      return () => subscriptions.delete(fn);
    },
    async execute(_user, _guild, { command, args }) {
      dispatched.push(command);
      if (command === "pause" || command === "resume")
        state.paused = command === "pause";
      if (command === "queue move") {
        const [row] = state.queue.splice(args.from - 1, 1);
        state.queue.splice(args.to - 1, 0, row);
      }
      state.revision++;
      for (const fn of subscriptions) fn();
      return { message: command + " completed." };
    },
  },
);
server.listen(port, "127.0.0.1");
await once(server, "listening");
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const screenshot = async (name) => {
    if (process.env.SONATA_SCREENSHOTS) {
      await mkdir(process.env.SONATA_SCREENSHOTS, { recursive: true });
      await page.screenshot({
        path: resolve(process.env.SONATA_SCREENSHOTS, name + ".png"),
      });
    }
  };
  await page.route(origin + "/auth/login", async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    const url = new URL(response.headers().location);
    assert.equal(url.origin, "https://discord.com");
    return route.fulfill({
      status: 303,
      headers: {
        "set-cookie": response.headers()["set-cookie"],
        location:
          origin +
          "/auth/callback?code=test&state=" +
          encodeURIComponent(url.searchParams.get("state")),
      },
    });
  });
  await page.goto(origin);
  await page.getByRole("link", { name: "Sign in with Discord" }).waitFor();
  await screenshot("landing-desktop");
  await page.getByRole("link", { name: "Sign in with Discord" }).click();
  await page.getByRole("heading", { name: "Evening Transit" }).waitFor();
  await screenshot("player-desktop");
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await page.getByRole("button", { name: "Resume", exact: true }).waitFor();
  await page.getByRole("link", { name: "Open queue" }).click();
  await page.getByRole("button", { name: "Move After Hours up" }).click();
  await page.waitForFunction(
    () =>
      document.querySelector(".queue-list strong")?.textContent ===
      "After Hours",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Toggle navigation" }).click();
  await page.getByRole("link", { name: "Player", exact: true }).click();
  await page.getByRole("heading", { name: "Evening Transit" }).waitFor();
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    "mobile player must fit the viewport",
  );
  await screenshot("player-mobile");
  for (const [hash, title] of [
    ["library", "Library"],
    ["playlists", "Playlists"],
    ["statistics", "Listening stats"],
    ["settings", "Server settings"],
    ["permissions", "DJ permissions"],
    ["filters", "Audio filters"],
    ["status", "System status"],
    ["operator", "Operator"],
    ["history", "History"],
    ["docs", "Using your music desk"],
    ["privacy", "Your listening data"],
  ]) {
    await page.evaluate((key) => (location.hash = key), hash);
    await page
      .getByRole("heading", { name: title, exact: true })
      .first()
      .waitFor();
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      "mobile " + hash + " must fit the viewport",
    );
  }
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("link", { name: "Sign in with Discord" }).waitFor();
  assert(dispatched.includes("pause") && dispatched.includes("queue move"));
  assert.deepEqual(errors, []);
  console.log(
    "Chromium passed: OAuth browser round trip, player, queue move, mobile navigation and overflow, all sections, logout.",
  );
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  globalThis.fetch = originalFetch;
}
