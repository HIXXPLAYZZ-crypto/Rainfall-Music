import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { type AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDashboard, RequestBudget } from "../apps/api/server.js";
import type { DashboardOptions, DashboardPort } from "../apps/api/contracts.js";

// Real HTTP listener and cookie/state handling. Only Discord and Redis are replaced.
const realFetch = globalThis.fetch;
const userId = "100000000000000001",
  guildId = "100000000000000002";
const origin = "http://localhost";
const options: Omit<DashboardOptions, "kv"> = {
  origin,
  clientId: userId,
  clientSecret: randomUUID(),
  sessionSecret: randomUUID(),
  assetsDir: "dist/dashboard",
};
async function fixture() {
  const data = new Map<string, string>();
  const kv: DashboardOptions["kv"] = {
    get: async (key) => data.get(key) ?? null,
    set: async (key, value) => {
      data.set(key, value);
    },
    del: async (key) => {
      data.delete(key);
    },
    take: async (key) => {
      const v = data.get(key) ?? null;
      data.delete(key);
      return v;
    },
  };
  const port: DashboardPort = {
    guilds: vi.fn(async () => [{ id: guildId, name: "Listening room" }]),
    execute: vi.fn(async () => ({ message: "Changed." })),
    view: vi.fn(async () => ({
      revision: 1,
      current: null,
      queue: [],
      queueOffset: 0,
      queueSize: 0,
      history: [],
      positionMs: 0,
      sampledAt: Date.now(),
      speed: 1,
      paused: false,
      volume: 70,
      loop: "off",
      autoplay: false,
      filters: [],
      voice: null,
      inVoice: false,
      canManage: false,
      operator: false,
      settings: { volume: 70, maxQueue: 500, djRoles: [], language: "en" },
    })),
    subscribe: vi.fn(() => () => {}),
  };
  const server = createDashboard({ ...options, kv }, port);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const exchanges: RequestInit[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    if (input.endsWith("/oauth2/token")) {
      exchanges.push(init);
      return Response.json({ access_token: randomUUID() });
    }
    if (input.includes("/@me/guilds?")) return Response.json([{ id: guildId }]);
    if (input.endsWith("/users/@me"))
      return Response.json({ id: userId, username: "Listener" });
    if (input.endsWith("/token/revoke"))
      return new Response(null, { status: 200 });
    throw new Error("Unexpected provider request in test");
  });
  const req = (path: string, init?: RequestInit) =>
    realFetch(base + path, { redirect: "manual", ...init });
  async function start() {
    const r = await req("/auth/login");
    const login = new URL(r.headers.get("location")!);
    return {
      flow: r.headers.getSetCookie()[0].split(";")[0],
      state: login.searchParams.get("state")!,
      login,
    };
  }
  async function login() {
    const { flow, state } = await start();
    const callback = await req("/auth/callback?code=example&state=" + state, {
      headers: { cookie: flow },
    });
    expect(callback.status).toBe(303);
    const cookie = callback.headers
      .getSetCookie()
      .find((c) => c.startsWith("dial_sid="))!
      .split(";")[0];
    const { csrf } = (await (
      await req("/api/session", { headers: { cookie } })
    ).json()) as { csrf: string };
    return { cookie, csrf };
  }
  return {
    req,
    start,
    login,
    exchanges,
    data,
    kv,
    port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
describe("dashboard HTTP boundary", () => {
  let app: Awaited<ReturnType<typeof fixture>>;
  beforeEach(async () => {
    app = await fixture();
  });
  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
  });
  it("requires a session and advertises browser security headers", async () => {
    const r = await app.req("/api/session");
    expect(r.status).toBe(401);
    expect(r.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(r.headers.get("cache-control")).toBe("no-store");
  });
  it("binds single-use OAuth state to the browser and exchanges a PKCE verifier", async () => {
    const { flow, state, login } = await app.start();
    expect(login.searchParams.get("scope")).toBe("identify guilds");
    expect(login.searchParams.get("code_challenge_method")).toBe("S256");
    expect(
      (await app.req("/auth/callback?code=test&state=" + state)).status,
    ).toBe(400);
    const path = "/auth/callback?code=test&state=" + state;
    const complete = await app.req(path, { headers: { cookie: flow } });
    expect(complete.status).toBe(303);
    expect(complete.headers.getSetCookie().join(" ")).toContain("HttpOnly");
    expect(
      new URLSearchParams(String(app.exchanges[0].body)).get("code_verifier"),
    ).toHaveLength(43);
    expect((await app.req(path, { headers: { cookie: flow } })).status).toBe(
      400,
    );
    expect(app.exchanges).toHaveLength(1);
  });
  it("rejects an altered cookie and confines guild data to the signed-in account", async () => {
    const { cookie } = await app.login();
    expect(
      (
        await app.req("/api/session", {
          headers: { cookie: cookie.slice(0, -1) + "!" },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.req("/api/guilds/" + userId + "/player", {
          headers: { cookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.req("/api/guilds/" + guildId + "/player", {
          headers: { cookie },
        })
      ).status,
    ).toBe(200);
    expect(app.port.view).toHaveBeenCalledExactlyOnceWith(userId, guildId, 0);
  });
  it("requires exact origin, CSRF token, typed JSON and an idempotency key before dispatch", async () => {
    const { cookie, csrf } = await app.login();
    const path = "/api/guilds/" + guildId + "/action";
    const headers = {
      "content-type": "application/json",
      origin,
      cookie,
      "x-csrf-token": csrf,
      "idempotency-key": randomUUID(),
    };
    const body = JSON.stringify({ command: "pause", args: {} });
    const post = (update: Record<string, string>, payload = body) =>
      app.req(path, {
        method: "POST",
        headers: { ...headers, ...update },
        body: payload,
      });
    expect((await post({ origin: "https://other.example" })).status).toBe(403);
    expect((await post({ "x-csrf-token": "" })).status).toBe(403);
    expect((await post({ "idempotency-key": "" })).status).toBe(400);
    expect(
      (
        await post(
          {},
          JSON.stringify({ command: "pause", args: {}, actor: userId }),
        )
      ).status,
    ).toBe(400);
    expect(app.port.execute).not.toHaveBeenCalled();
    expect((await post({})).status).toBe(200);
    expect(app.port.execute).toHaveBeenCalledExactlyOnceWith(
      userId,
      guildId,
      { command: "pause", args: {} },
      expect.any(String),
    );
  });
  it("streams invalidation signals, then closes access after sign-out", async () => {
    const { cookie, csrf } = await app.login();
    const controller = new AbortController();
    const stream = await app.req("/api/guilds/" + guildId + "/events", {
      headers: { cookie },
      signal: controller.signal,
    });
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    expect(
      new TextDecoder().decode((await stream.body!.getReader().read()).value),
    ).toContain("event: change\ndata: {}");
    controller.abort();
    const out = await app.req("/api/logout", {
      method: "POST",
      headers: { cookie, origin, "x-csrf-token": csrf },
    });
    expect(out.status).toBe(200);
    expect(
      (await app.req("/api/session", { headers: { cookie } })).status,
    ).toBe(401);
  });
  it("fails closed on loss of session storage without exposing system details", async () => {
    const { cookie } = await app.login();
    vi.spyOn(app.kv, "get").mockRejectedValue(
      new Error("private cache endpoint"),
    );
    const r = await app.req("/api/session", { headers: { cookie } });
    expect(r.status).toBe(503);
    expect(await r.text()).not.toContain("private cache endpoint");
  });
  it("expires the request budget and rejects unencrypted remote origins", () => {
    const budget = new RequestBudget();
    budget.check("user", 1, 0);
    expect(() => budget.check("user", 1, 1)).toThrow();
    expect(() => budget.check("user", 1, 60000)).not.toThrow();
    expect(() =>
      createDashboard(
        { ...options, origin: "http://public.example", kv: app.kv },
        app.port,
      ),
    ).toThrow(/HTTPS/);
  });
});
