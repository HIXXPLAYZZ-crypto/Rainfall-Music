import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { join } from "node:path";
import { z } from "zod";
import {
  WebError,
  type DashboardOptions,
  type DashboardPort,
} from "./contracts.js";

const token = () => randomBytes(32).toString("base64url");
const guildId = z.string().regex(/^\d{16,20}$/);
const guildList = z.array(z.object({ id: guildId })).max(200);
const profile = z.object({ id: guildId, username: z.string().max(100) });
const userSession = z.object({
  id: guildId,
  name: z.string(),
  csrf: z.string(),
  guildIds: z.array(guildId).max(2000),
});
const action = z
  .object({
    command: z
      .string()
      .min(1)
      .max(48)
      .regex(/^[a-z0-9]+(?: [a-z0-9]+)?$/),
    args: z
      .record(
        z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,30}$/),
        z.union([
          z.string().max(1000),
          z.number().finite().min(-1_000_000_000).max(Number.MAX_SAFE_INTEGER),
          z.boolean(),
        ]),
      )
      .refine((value) => Object.keys(value).length <= 8),
  })
  .strict();
type Session = z.infer<typeof userSession>;
const expiresIn = 8 * 60 * 60;

function equal(a: string, b: string) {
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}
function redirect(res: ServerResponse, location: string) {
  res.writeHead(303, { Location: location });
  res.end();
}
async function readRequest(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    throw new WebError(415, "Use JSON for this request.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new WebError(413, "This request is too large.");
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
  } catch {
    throw new WebError(400, "Invalid JSON.");
  }
}
async function oauthFetch(path: string, init: RequestInit) {
  const response = await fetch("https://discord.com/api/" + path, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok)
    throw new WebError(
      response.status === 429 ? 429 : 502,
      "Discord sign-in is temporarily unavailable. Please try again.",
    );
  return response;
}
function checkOrigin(origin: string) {
  const url = new URL(origin);
  if (
    url.origin !== origin ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
      ))
  ) {
    throw new Error(
      "Set the dashboard origin to an HTTPS origin, or use HTTP on localhost.",
    );
  }
  return url.protocol === "https:";
}
/** Fixed window, deliberately ignores forwarded headers from untrusted clients. */
export class RequestBudget {
  private readonly entries = new Map<
    string,
    { until: number; count: number }
  >();
  check(key: string, limit: number, now = Date.now()) {
    let window = this.entries.get(key);
    if (!window || now >= window.until) {
      if (this.entries.size >= 8192) {
        for (const [id, value] of this.entries)
          if (value.until <= now) this.entries.delete(id);
        if (this.entries.size >= 8192)
          throw new WebError(429, "Please try again in a minute.");
      }
      window = { until: now + 60_000, count: 0 };
      this.entries.set(key, window);
    }
    if (++window.count > limit)
      throw new WebError(429, "Please try again in a minute.");
  }
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderSpotifyPage(
  res: ServerResponse,
  status: number,
  title: string,
  detail: string,
  ok: boolean,
) {
  const accent = ok ? "#1DB954" : "#E53935";
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} - Rainfall Music</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0e1116;color:#f3f4f6;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:460px;margin:24px;padding:28px;border-radius:14px;background:#161b22;border:1px solid #30363d;box-shadow:0 12px 32px rgba(0,0,0,.4)}
h1{margin:0 0 12px;font-size:20px;color:${accent}}
p{margin:0;line-height:1.5;color:#c9d1d9}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(detail)}</p>
</main>
</body>
</html>`;
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(body);
}

async function handleSpotifyCallback(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  budget: RequestBudget,
  completeSpotifyOAuth: (params: {
    code: string;
    state: string;
  }) => Promise<{ message: string }>,
  log?: (event: string, requestId: string) => void,
  requestId = "spcb",
) {
  budget.check("spcb:" + req.socket.remoteAddress, 30);
  const oauthErr = url.searchParams.get("error");
  if (oauthErr) {
    renderSpotifyPage(
      res,
      400,
      "Spotify Authorization Cancelled",
      oauthErr === "access_denied"
        ? "Authorization was cancelled. You can close this window and return to Discord."
        : "Spotify denied authorization. Run /spotify connect in Discord to retry.",
      false,
    );
    return;
  }
  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";
  if (!code || !state) {
    renderSpotifyPage(
      res,
      400,
      "Missing OAuth Parameters",
      "The Spotify callback URL is incomplete. Run /spotify connect in Discord to start again.",
      false,
    );
    return;
  }
  try {
    const result = await completeSpotifyOAuth({ code, state });
    renderSpotifyPage(
      res,
      200,
      "Spotify Connected",
      result.message + " You may now close this tab and return to Discord.",
      true,
    );
  } catch (err) {
    const isPublic =
      err instanceof Error && err.constructor?.name === "PublicError";
    if (!isPublic) log?.("spotify.oauth.callback_failed", requestId);
    renderSpotifyPage(
      res,
      400,
      "Spotify Connection Failed",
      isPublic
        ? err.message
        : "Unable to complete Spotify sign-in. Run /spotify connect in Discord to retry.",
      false,
    );
  }
}

export function createSpotifyCallbackServer(opts: {
  origin: string;
  path?: string;
  completeSpotifyOAuth: (params: {
    code: string;
    state: string;
  }) => Promise<{ message: string }>;
  log?: (event: string, requestId: string) => void;
}) {
  const budget = new RequestBudget();
  const callbackPath = opts.path ?? "/auth/spotify/callback";
  return createServer(
    { requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 12_288 },
    (req, res) => {
      const id = randomUUID();
      res.setHeader("X-Request-Id", id);
      const url = new URL(req.url ?? "/", opts.origin);
      if (req.method === "GET" && url.pathname === callbackPath) {
        void handleSpotifyCallback(
          req,
          res,
          url,
          budget,
          opts.completeSpotifyOAuth,
          opts.log,
          id,
        ).catch((err) => {
          if (err instanceof WebError && err.status === 429) {
            renderSpotifyPage(
              res,
              429,
              "Too Many Requests",
              "Too many Spotify callback attempts. Wait a minute and retry.",
              false,
            );
            return;
          }
          if (!res.headersSent) {
            renderSpotifyPage(
              res,
              500,
              "Callback Error",
              "Unable to process Spotify authorization callback.",
              false,
            );
          }
        });
        return;
      }
      renderSpotifyPage(
        res,
        404,
        "Not Found",
        "This endpoint only accepts the Spotify OAuth callback.",
        false,
      );
    },
  );
}

export function createDashboard(
  options: DashboardOptions,
  port: DashboardPort,
) {
  const secure = checkOrigin(options.origin);
  if (
    !options.clientId ||
    !options.clientSecret ||
    Buffer.byteLength(options.sessionSecret) < 32
  )
    throw new Error(
      "Configure the Discord OAuth credentials and a session secret of at least 32 bytes.",
    );
  const names = {
    sid: (secure ? "__Host-" : "") + "dial_sid",
    flow: (secure ? "__Host-" : "") + "dial_flow",
  };
  const callback = options.origin + "/auth/callback";
  const budget = new RequestBudget();
  const streams = new Map<string, number>();
  const sign = (id: string) =>
    createHmac("sha256", options.sessionSecret).update(id).digest("base64url");
  const cookie = (name: string, value: string, age: number) =>
    name +
    "=" +
    value +
    "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" +
    age +
    (secure ? "; Secure" : "");
  const readCookie = (req: IncomingMessage, name: string) => {
    const match = req.headers.cookie
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(name + "="))
      ?.slice(name.length + 1);
    return match &&
      /^[\w-]{43}\.[\w-]{43}$/.test(match) &&
      equal(sign(match.slice(0, 43)), match.slice(44))
      ? match.slice(0, 43)
      : undefined;
  };
  async function session(
    req: IncomingMessage,
  ): Promise<{ key: string; user: Session }> {
    const sid = readCookie(req, names.sid);
    const key = "web:session:" + sid;
    const raw = sid && (await options.kv.get(key));
    if (!raw) throw new WebError(401, "Sign in with Discord to continue.");
    return { key, user: userSession.parse(JSON.parse(raw)) };
  }
  async function completeOAuth(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ) {
    const flow = readCookie(req, names.flow);
    const state = url.searchParams.get("state") ?? "";
    if (!flow || !equal(state, flow))
      throw new WebError(400, "Your sign-in request expired. Start again.");
    const verifier = await options.kv.take("web:flow:" + flow);
    res.setHeader("Set-Cookie", cookie(names.flow, "", 0));
    if (!verifier)
      throw new WebError(400, "Your sign-in request expired. Start again.");
    const code = url.searchParams.get("code");
    if (!code || code.length > 500)
      throw new WebError(
        400,
        "Sign-in was cancelled. Return to the dashboard to try again.",
      );
    const auth = {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization:
        "Basic " +
        Buffer.from(options.clientId + ":" + options.clientSecret).toString(
          "base64",
        ),
    };
    const response = await oauthFetch("oauth2/token", {
      method: "POST",
      headers: auth,
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: callback,
        code_verifier: verifier,
      }),
    });
    const access = z
      .object({ access_token: z.string().min(1) })
      .parse(await response.json()).access_token;
    const headers = { Authorization: "Bearer " + access };
    let user: Session;
    try {
      const me = profile.parse(
        await (await oauthFetch("v10/users/@me", { headers })).json(),
      );
      const ids: string[] = [];
      for (let page = 0; page < 10; page++) {
        const after = page ? "&after=" + ids.at(-1) : "";
        const batch = guildList.parse(
          await (
            await oauthFetch("v10/users/@me/guilds?limit=200" + after, {
              headers,
            })
          ).json(),
        );
        ids.push(...batch.map((g) => g.id));
        if (batch.length < 200) break;
      }
      user = { id: me.id, name: me.username, guildIds: ids, csrf: token() };
    } finally {
      // Local credentials expire independently of provider revocation availability.
      await oauthFetch("oauth2/token/revoke", {
        method: "POST",
        headers: auth,
        body: new URLSearchParams({ token: access }),
      }).catch(() => options.log?.("dashboard.oauth.revoke_failed", "oauth"));
    }
    const sid = token();
    const old = readCookie(req, names.sid);
    if (old) await options.kv.del("web:session:" + old);
    await options.kv.set("web:session:" + sid, JSON.stringify(user), expiresIn);
    res.setHeader("Set-Cookie", [
      cookie(names.flow, "", 0),
      cookie(names.sid, sid + "." + sign(sid), expiresIn),
    ]);
    redirect(res, "/");
  }
  async function route(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string,
  ) {
    const url = new URL(req.url ?? "/", options.origin);
    if (url.origin !== options.origin)
      throw new WebError(400, "Invalid request URL.");
    const path = url.pathname;
    if (
      req.method === "GET" &&
      (path === "/" ||
        path === "/favicon.svg" ||
        /^\/assets\/[\w.-]+\.(js|css|woff2)$/.test(path))
    ) {
      const name = path === "/" ? "index.html" : path.slice(1);
      let asset: Buffer;
      try {
        asset = await readFile(join(options.assetsDir, name));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT")
          throw new WebError(
            404,
            "Dashboard asset unavailable. Run the dashboard build.",
          );
        throw e;
      }
      const ext = name.split(".").at(-1)!;
      const types: Record<string, string> = {
        html: "text/html; charset=utf-8",
        js: "text/javascript",
        css: "text/css",
        svg: "image/svg+xml",
        woff2: "font/woff2",
      };
      res.writeHead(200, {
        "Content-Type": types[ext]!,
        "Cache-Control": path.startsWith("/assets/")
          ? "public,max-age=31536000,immutable"
          : "no-cache",
      });
      res.end(asset);
      return;
    }
    if (req.method === "GET" && path === "/auth/login") {
      budget.check("login:" + req.socket.remoteAddress, 60);
      const flow = token(),
        verifier = token(),
        challenge = createHash("sha256").update(verifier).digest("base64url");
      await options.kv.set("web:flow:" + flow, verifier, 600);
      res.setHeader(
        "Set-Cookie",
        cookie(names.flow, flow + "." + sign(flow), 600),
      );
      redirect(
        res,
        "https://discord.com/oauth2/authorize?" +
          new URLSearchParams({
            client_id: options.clientId,
            response_type: "code",
            scope: "identify guilds",
            redirect_uri: callback,
            state: flow,
            code_challenge: challenge,
            code_challenge_method: "S256",
          }),
      );
      return;
    }
    if (req.method === "GET" && path === "/auth/callback")
      return completeOAuth(req, res, url);
    if (
      req.method === "GET" &&
      path === "/auth/spotify/callback" &&
      options.spotifyCallback
    ) {
      return handleSpotifyCallback(
        req,
        res,
        url,
        budget,
        options.spotifyCallback,
        options.log,
        requestId,
      );
    }
    if (!path.startsWith("/api/")) throw new WebError(404, "Page not found.");
    const { key, user } = await session(req);
    budget.check("user:" + user.id, 180);
    if (req.method === "POST") {
      if (
        req.headers.origin !== options.origin ||
        !equal(String(req.headers["x-csrf-token"] ?? ""), user.csrf)
      )
        throw new WebError(
          403,
          "Reload the dashboard before submitting this change.",
        );
      budget.check("write:" + user.id, 40);
    }
    if (req.method === "GET" && path === "/api/session") {
      json(res, 200, {
        name: user.name,
        csrf: user.csrf,
        guilds: await port.guilds(user.id, user.guildIds),
      });
      return;
    }
    if (req.method === "POST" && path === "/api/logout") {
      await options.kv.del(key);
      res.setHeader("Set-Cookie", cookie(names.sid, "", 0));
      json(res, 200, { ok: true });
      return;
    }
    const match = /^\/api\/guilds\/(\d{16,20})\/(player|action|events)$/.exec(
      path,
    );
    if (!match) throw new WebError(404, "Page not found.");
    const [, id, endpoint] = match;
    if (!id || !user.guildIds.includes(id))
      throw new WebError(403, "This server is unavailable.");
    if (req.method === "GET" && endpoint === "player") {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000)
        throw new WebError(400, "Invalid queue page.");
      json(res, 200, await port.view(user.id, id, offset));
      return;
    }
    if (req.method === "POST" && endpoint === "action") {
      const parsed = action.safeParse(await readRequest(req));
      if (!parsed.success)
        throw new WebError(400, "Invalid control or setting.");
      const keyHeader = req.headers["idempotency-key"];
      if (typeof keyHeader !== "string" || !/^[\da-f-]{36}$/i.test(keyHeader))
        throw new WebError(400, "A valid action ID is required.");
      const result = await port.execute(
        user.id,
        id,
        parsed.data,
        sign(user.id + ":" + id + ":" + keyHeader),
      );
      json(res, 200, result);
      return;
    }
    if (req.method === "GET" && endpoint === "events") {
      if (streams.size >= 2048 || (streams.get(user.id) ?? 0) >= 3)
        throw new WebError(429, "Close an extra dashboard tab to reconnect.");
      await port.view(user.id, id, 0);
      if (res.destroyed) return;
      streams.set(user.id, (streams.get(user.id) ?? 0) + 1);
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
      });
      res.write("retry: 5000\nevent: change\ndata: {}\n\n");
      let pending: ReturnType<typeof setTimeout> | undefined;
      const unsubscribe = port.subscribe(id, () => {
        if (pending) return;
        pending = setTimeout(() => {
          pending = undefined;
          if (!res.write("event: change\ndata: {}\n\n")) res.end();
        }, 350);
      });
      let checking = false;
      const heartbeat = setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
          if (!(await options.kv.get(key))) {
            res.end();
            return;
          }
          await port.view(user.id, id, 0);
          if (!res.write(": heartbeat\n\n")) res.end();
        } catch {
          options.log?.("dashboard.events.access_lost", requestId);
          res.end();
        } finally {
          checking = false;
        }
      }, 30_000);
      res.on("close", () => {
        clearInterval(heartbeat);
        clearTimeout(pending);
        unsubscribe();
        const count = (streams.get(user.id) ?? 1) - 1;
        if (count) streams.set(user.id, count);
        else streams.delete(user.id);
      });
      return;
    }
    throw new WebError(405, "Unsupported request method.");
  }
  return createServer(
    { requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 12_288 },
    (req, res) => {
      const id = randomUUID();
      res.setHeader("X-Request-Id", id);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader(
        "Permissions-Policy",
        "microphone=(), camera=(), geolocation=()",
      );
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https://i.ytimg.com https://i1.sndcdn.com https://cdn.discordapp.com https://i.scdn.co https://f4.bcbits.com https://static-cdn.jtvnw.net; connect-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
      );
      if (secure)
        res.setHeader("Strict-Transport-Security", "max-age=31536000");
      void route(req, res, id).catch((err: unknown) => {
        if (!(err instanceof WebError) || err.status >= 500)
          options.log?.("dashboard.request.failed", id);
        if (res.headersSent) {
          res.end();
          return;
        }
        if (err instanceof WebError && err.status === 429)
          res.setHeader("Retry-After", "60");
        json(res, err instanceof WebError ? err.status : 503, {
          error:
            err instanceof WebError
              ? err.message
              : "The service is temporarily unavailable.",
          requestId: id,
        });
      });
    },
  );
}
