import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import type {
  WebAction,
  WebGuild,
  WebTrack,
  WebView,
} from "../../api/contracts.js";
import { Icon } from "./icons.js";
import "./style.css";

type Session = { name: string; csrf: string; guilds: WebGuild[] };
type Reply = {
  message: string;
  rows?: Record<string, string | number | boolean>[];
  download?: unknown;
};
type Run = (
  command: string,
  args?: WebAction["args"],
) => Promise<Reply | undefined>;
const links = [
  ["player", "Player", "player"],
  ["queue", "Queue", "queue"],
  ["playlists", "Playlists", "lists"],
  ["library", "Library", "library"],
  ["history", "History", "history"],
  ["statistics", "Listening stats", "stats"],
  ["filters", "Audio filters", "filters"],
  ["permissions", "DJ permissions", "shield"],
  ["settings", "Server settings", "settings"],
  ["status", "System status", "signal"],
  ["operator", "Operator", "shield"],
  ["docs", "Guide", "docs"],
  ["privacy", "Privacy", "shield"],
] as const;
type Page = (typeof links)[number][0];
const titleFor = (page: Page) => links.find((item) => item[0] === page)![1];
function toPage(): Page {
  const hash = location.hash.slice(1);
  return links.find((item) => item[0] === hash)?.[0] ?? "player";
}

const eqPresetNames = [
  "flat",
  "bass",
  "treble",
  "pop",
  "rock",
  "jazz",
  "electronic",
  "classical",
  "vocal",
  "soft",
];
const filterList = [
  "bassboost",
  "treble",
  "nightcore",
  "vaporwave",
  "8d",
  "karaoke",
  "tremolo",
  "vibrato",
  "rotation",
  "distortion",
  "lowpass",
  "highpass",
  "mono",
  "normalize",
];

function Configuration({
  page,
  v,
  run,
  busy,
}: {
  page: "filters" | "settings" | "permissions";
  v: WebView;
  run: Run;
  busy: boolean;
}) {
  const [presets, setPresets] = useState(v.filters);
  const [eqPreset, setEqPreset] = useState("flat");
  const [role, setRole] = useState("");
  const [noPrefixMember, setNoPrefixMember] = useState("");
  const [permission, setPermission] = useState("play");
  const locked = busy || !v.canManage;

  if (page === "filters") {
    const audioLocked = busy || !v.inVoice;
    return (
      <>
        <section className="card">
          <h2>Audio filters</h2>
          <p>Choose compatible effects and apply them to the active player.</p>
          <div className="preset-grid">
            {filterList.map((f) => (
              <label className="preset" key={f}>
                <input
                  type="checkbox"
                  checked={presets.includes(f)}
                  disabled={audioLocked}
                  onChange={(e) =>
                    setPresets((current) =>
                      e.target.checked
                        ? [...current, f]
                        : current.filter((k) => k !== f),
                    )
                  }
                />
                {f === "8d"
                  ? "8D"
                  : f === "highpass"
                    ? "High-pass EQ"
                    : f.charAt(0).toUpperCase() + f.slice(1)}
              </label>
            ))}
          </div>
          <div className="actions">
            <button
              className="primary"
              disabled={audioLocked || !presets.length}
              onClick={() =>
                void run("filter set", { preset: presets.join(",") })
              }
            >
              Apply filters
            </button>
            <button
              className="secondary"
              disabled={audioLocked}
              onClick={async () => {
                if (await run("filter reset")) setPresets([]);
              }}
            >
              Reset filters
            </button>
          </div>
        </section>
        <section className="card">
          <h3>Equalizer and timescale</h3>
          <div className="form-stack">
            <label>
              Equalizer preset
              <select
                disabled={audioLocked}
                value={eqPreset}
                onChange={(e) => setEqPreset(e.target.value)}
              >
                {eqPresetNames.map((p) => (
                  <option value={p} key={p}>
                    {p.charAt(0).toUpperCase() + p.slice(1)}
                  </option>
                ))}
              </select>
            </label>
            <div>
              <button
                className="secondary"
                disabled={audioLocked}
                onClick={() => void run("equalizer", { preset: eqPreset })}
              >
                Apply EQ preset
              </button>
            </div>
            <Form
              text="Pitch multiplier (0.5 – 2.0)"
              type="number"
              initial={String(v.tuning?.pitch ?? 1)}
              min={0.5}
              max={2}
              step="0.05"
              disabled={audioLocked}
              onSave={(value) => run("pitch", { value: Number(value) })}
            />
            <Form
              text="Speed multiplier (0.5 – 2.0)"
              type="number"
              initial={String(v.tuning?.speed ?? 1)}
              min={0.5}
              max={2}
              step="0.05"
              disabled={audioLocked}
              onSave={(value) => run("speed", { value: Number(value) })}
            />
            <Form
              text="Rate multiplier (0.5 – 2.0)"
              type="number"
              initial={String(v.tuning?.rate ?? 1)}
              min={0.5}
              max={2}
              step="0.05"
              disabled={audioLocked}
              onSave={(value) => run("rate", { value: Number(value) })}
            />
          </div>
        </section>
      </>
    );
  }

  if (page === "permissions") {
    return (
      <section className="card">
        <h2>DJ permissions</h2>
        <p>
          {v.canManage
            ? "Assign a Discord role and adjust its individual controls."
            : "Server managers can change these settings."}
        </p>
        <div className="form-stack">
          <p className="value-line">
            DJ roles{" "}
            <strong>
              {v.settings.djRoles.join(", ") ||
                (v.canManage ? "None assigned" : "Manager access required")}
            </strong>
          </p>
          <label>
            Discord role ID
            <input
              disabled={locked}
              value={role}
              inputMode="numeric"
              maxLength={20}
              onChange={(e) => setRole(e.target.value)}
            />
          </label>
          <div className="actions">
            <button
              className="primary"
              disabled={locked || !/^\d{16,20}$/.test(role)}
              onClick={() => void run("setup dj", { role, mode: "add" })}
            >
              Add DJ role
            </button>
            <button
              className="secondary"
              disabled={locked || !/^\d{16,20}$/.test(role)}
              onClick={() => void run("setup dj", { role, mode: "remove" })}
            >
              Remove DJ role
            </button>
          </div>
          <label>
            DJ-only playback mode
            <select
              disabled={locked}
              value={String(v.settings.djOnly ?? false)}
              onChange={(e) =>
                void run("setup advanced", {
                  key: "djOnly",
                  value: e.target.value,
                })
              }
            >
              <option value="false">Open requests (default)</option>
              <option value="true">Require DJ role</option>
            </select>
          </label>
          <label>
            Individual permission
            <select
              value={permission}
              disabled={locked}
              onChange={(e) => setPermission(e.target.value)}
            >
              {[
                "play",
                "skip",
                "stop",
                "pause",
                "volume",
                "filters",
                "queue",
                "move",
                "settings",
                "playlist",
                "stay247",
                "noprefix",
              ].map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </label>
          <div className="actions">
            {[true, false].map((allow) => (
              <button
                key={String(allow)}
                className="secondary"
                disabled={locked || !/^\d{16,20}$/.test(role)}
                onClick={() =>
                  void run("setup permissions", { role, permission, allow })
                }
              >
                {allow ? "Allow" : "Deny"}
              </button>
            ))}
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="card">
      <h2>Server settings</h2>
      <p>
        {v.canManage
          ? "Changes apply to this server."
          : "Server manager access is required to edit these values."}
      </p>
      <div className="form-stack">
        <Form
          text="Default volume"
          type="number"
          unit="%"
          min={0}
          max={100}
          initial={String(v.settings.volume)}
          disabled={locked}
          onSave={(value) => run("setup volume", { value: Number(value) })}
        />
        <Form
          text="Maximum queue length"
          type="number"
          min={1}
          max={10000}
          initial={String(v.settings.maxQueue)}
          disabled={locked}
          onSave={(value) => run("setup limits", { value: Number(value) })}
        />
        <Form
          text="Idle disconnect timeout"
          type="number"
          unit="s"
          min={10}
          max={86400}
          initial={String(v.settings.idleSeconds ?? 300)}
          disabled={locked}
          onSave={(value) => run("setup idle", { seconds: Number(value) })}
        />
        <Form
          text="Vote skip threshold"
          type="number"
          unit="%"
          min={1}
          max={100}
          initial={String(v.settings.votePercent ?? 50)}
          disabled={locked}
          onSave={(value) => run("setup threshold", { value: Number(value) })}
        />
        <Form
          text="Command cooldown"
          type="number"
          unit="s"
          min={0}
          max={60}
          initial={String(v.settings.cooldownSeconds ?? 1)}
          disabled={locked}
          onSave={(value) => run("setup cooldown", { seconds: Number(value) })}
        />
        <Form
          text="Default crossfade"
          type="number"
          unit="s"
          min={0}
          max={15}
          initial={String(v.settings.crossfadeSeconds ?? 0)}
          disabled={locked}
          onSave={(value) =>
            run("setup advanced", { key: "crossfadeSeconds", value })
          }
        />
        <Form
          text="Search sources (comma-separated)"
          initial={(v.settings.searchSources ?? ["soundcloud"]).join(",")}
          disabled={locked}
          onSave={(value) => run("setup sources", { value })}
        />
        <label>
          Panel language
          <select
            disabled={locked}
            value={v.settings.language}
            onChange={(e) =>
              void run("setup language", { locale: e.target.value })
            }
          >
            {Object.entries({
              en: "English",
              hi: "हिन्दी",
              es: "Español",
              fr: "Français",
              de: "Deutsch",
              pt: "Português",
              ja: "日本語",
              ko: "한국어",
              ar: "العربية",
            }).map(([k, name]) => (
              <option value={k} key={k}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Default autoplay
          <select
            disabled={locked}
            value={String(v.settings.autoplay ?? false)}
            onChange={(e) =>
              void run("setup autoplay", { enabled: e.target.value === "true" })
            }
          >
            <option value="false">Disabled</option>
            <option value="true">Enabled</option>
          </select>
        </label>
        <label>
          24/7 voice retention
          <select
            disabled={locked}
            value={String(v.settings.stay247 ?? false)}
            onChange={(e) =>
              void run("setup 247", { enabled: e.target.value === "true" })
            }
          >
            <option value="false">Disconnect when idle</option>
            <option value="true">Stay connected 24/7</option>
          </select>
        </label>
        <label>
          Track announcements
          <select
            disabled={locked}
            value={String(v.settings.announce ?? false)}
            onChange={(e) =>
              void run("setup announce", { enabled: e.target.value === "true" })
            }
          >
            <option value="false">Off</option>
            <option value="true">Announce in voice chat</option>
          </select>
        </label>
        <label>
          Explicit tracks
          <select
            disabled={locked}
            value={String(v.settings.allowExplicit ?? true)}
            onChange={(e) =>
              void run("setup explicit", { enabled: e.target.value === "true" })
            }
          >
            <option value="true">Allowed</option>
            <option value="false">Require confirmed clean</option>
          </select>
        </label>
        <label>
          Text prefix mode
          <select
            disabled={locked}
            value={String(v.settings.prefixMode ?? true)}
            onChange={(e) =>
              void run("prefix mode", { enabled: e.target.value === "true" })
            }
          >
            <option value="true">Enabled</option>
            <option value="false">Disabled</option>
          </select>
        </label>
        <Form
          key={"prefix-" + (v.settings.prefix ?? "!")}
          text="Command prefix"
          initial={v.settings.prefix ?? "!"}
          disabled={locked}
          onSave={(value) => run("prefix set", { value })}
        />
        <p className="value-line">
          Per-member no-prefix{" "}
          <strong>
            {v.canManage
              ? v.settings.noPrefixUsers?.join(", ") || "None assigned"
              : (v.settings.noPrefixCount ?? 0) + " members"}
          </strong>
        </p>
        <label>
          Discord member ID
          <input
            disabled={locked}
            value={noPrefixMember}
            inputMode="numeric"
            maxLength={22}
            onChange={(e) => setNoPrefixMember(e.target.value)}
          />
        </label>
        <div className="actions">
          <button
            className="primary"
            disabled={locked || !/^\d{16,22}$/.test(noPrefixMember)}
            onClick={() =>
              void run("prefix noprefix", {
                action: "add",
                member: noPrefixMember,
              })
            }
          >
            Grant no-prefix
          </button>
          <button
            className="secondary"
            disabled={locked || !/^\d{16,22}$/.test(noPrefixMember)}
            onClick={() =>
              void run("prefix noprefix", {
                action: "remove",
                member: noPrefixMember,
              })
            }
          >
            Revoke no-prefix
          </button>
          <button
            className="secondary"
            disabled={locked || !(v.settings.noPrefixCount ?? 0)}
            onClick={() => void run("prefix noprefix", { action: "clear" })}
          >
            Clear all
          </button>
        </div>
      </div>
    </section>
  );
}

function Desk({
  session,
  guild,
  page,
}: {
  session: Session;
  guild: WebGuild;
  page: Page;
}) {
  const [state, setState] = useState<WebView>();
  const [warning, setWarning] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [offset, setOffset] = useState(0);
  const inflight = useRef(false);
  const alive = useRef(true);
  const base = "/api/guilds/" + guild.id;
  const pageOffset = page === "queue" ? offset : 0;
  const refresh = useCallback(async () => {
    const view = await api<WebView>(base + "/player?offset=" + pageOffset);
    if (alive.current)
      setState((old) => (!old || view.revision >= old.revision ? view : old));
  }, [base, pageOffset]);

  useEffect(() => {
    let active = true;
    alive.current = true;
    const report = (err: unknown) => {
      if (active) {
        setWarning(
          err instanceof Error ? err.message : "Could not load the player.",
        );
        setState(undefined);
      }
    };
    const stream = new EventSource(base + "/events");
    const sync = () => {
      if (active) {
        void refresh()
          .then(() => {
            if (active) setWarning("");
          })
          .catch(report);
      }
    };
    stream.onopen = () => {
      if (active) setConnected(true);
    };
    stream.onerror = () => {
      if (active) setConnected(false);
    };
    stream.addEventListener("change", sync);
    sync();
    return () => {
      active = false;
      alive.current = false;
      stream.close();
    };
  }, [base, refresh]);

  const run: Run = useCallback(
    async (command, args = {}) => {
      const reading = [
        "favorites",
        "history",
        "listeningstats",
        "toptracks",
        "topartists",
        "playlist list",
        "playlist view",
        "status",
        "nodeinfo",
        "dev health",
        "dev nodes",
        "dev metrics",
        "dev cache",
      ].includes(command);
      if (!reading && inflight.current) return;
      if (!reading) {
        inflight.current = true;
        setBusy(true);
        setWarning("");
        setNotice("");
      }
      try {
        const result = await api<Reply>(base + "/action", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": session.csrf,
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({ command, args }),
        });
        if (!reading && alive.current) {
          setNotice(result.message);
          await refresh();
        }
        return result;
      } catch (err) {
        if (alive.current)
          setWarning(
            err instanceof Error ? err.message : "Unable to apply this change.",
          );
      } finally {
        if (!reading) {
          inflight.current = false;
          if (alive.current) setBusy(false);
        }
      }
    },
    [base, session.csrf, refresh],
  );

  if (page === "docs" || page === "privacy") return <PublicText page={page} />;
  return (
    <>
      <div className="page-heading">
        <div className="kicker">{guild.name}</div>
        <div className="card-top">
          <h1>{page === "player" ? "Listening room" : titleFor(page)}</h1>
          <span className={"connection " + (connected ? "online" : "")}>
            <i />
            {connected ? "Live sync" : "Reconnecting"}
          </span>
        </div>
      </div>
      {warning && (
        <div role="alert" className="notice error">
          {warning} <button onClick={() => location.reload()}>Reload</button>
        </div>
      )}
      {notice && (
        <div role="status" className="notice success">
          {notice}
        </div>
      )}
      {!state && !warning && <p className="empty">Loading your server…</p>}
      {state &&
        (page === "player" ? (
          <Player v={state} run={run} busy={busy} />
        ) : page === "queue" ? (
          <Queue v={state} run={run} busy={busy} onOffset={setOffset} />
        ) : page === "settings" ||
          page === "permissions" ||
          page === "filters" ? (
          <Configuration
            key={
              page +
              ":" +
              state.filters.join() +
              ":" +
              JSON.stringify(state.settings)
            }
            page={page}
            v={state}
            run={run}
            busy={busy}
          />
        ) : page === "operator" && !state.operator ? (
          <p className="notice">Operator access is required.</p>
        ) : (
          <Collection key={page} page={page} v={state} run={run} busy={busy} />
        ))}
    </>
  );
}

function App() {
  const [session, setSession] = useState<Session | null>();
  const [error, setError] = useState("");
  const [page, setPage] = useState(toPage);
  const [guildId, setGuildId] = useState("");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const handler = () => {
      setPage(toPage());
      setOpen(false);
    };
    window.addEventListener("hashchange", handler);
    return () => window.removeEventListener("hashchange", handler);
  }, []);

  useEffect(() => {
    void api<Session>("/api/session")
      .then((s) => {
        setSession(s);
        const last =
          localStorage.getItem("rainfall-guild") ??
          localStorage.getItem("sonata-guild");
        setGuildId(
          s.guilds.find((g) => g.id === last)?.id || s.guilds[0]?.id || "",
        );
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) setSession(null);
        else setError("Could not reach the dashboard service.");
      });
  }, []);

  if (error) {
    return (
      <div className="public-shell">
        <Logo />
        <p role="alert" className="notice error">
          {error} <button onClick={() => location.reload()}>Try again</button>
        </p>
      </div>
    );
  }
  if (session === undefined) {
    return (
      <div className="public-shell">
        <Logo />
        <p role="status">Opening your music desk…</p>
      </div>
    );
  }
  if (!session) return <Landing page={page} />;
  const guild = session.guilds.find((g) => g.id === guildId);
  return (
    <div className="app-shell">
      <aside className={"sidebar " + (open ? "open" : "")}>
        <Logo />
        <nav aria-label="Main navigation">
          {links.map(([id, label, icon], index) => (
            <div key={id}>
              {[0, 6, 11].includes(index) && (
                <div className="nav-label">
                  {index === 0
                    ? "WORKSPACE"
                    : index === 6
                      ? "SERVER"
                      : "RESOURCES"}
                </div>
              )}
              <a
                href={"#" + id}
                aria-current={page === id ? "page" : undefined}
                className={page === id ? "active" : ""}
                onClick={() => setOpen(false)}
              >
                <Icon name={icon} />
                {label}
              </a>
            </div>
          ))}
        </nav>
      </aside>
      <div className="desk">
        <header className="topbar">
          <Control
            icon="menu"
            label="Toggle navigation"
            onClick={() => setOpen(!open)}
          />
          <label className="guild-choice">
            Server
            <select
              aria-label="Choose a server"
              value={guildId}
              onChange={(e) => {
                setGuildId(e.target.value);
                localStorage.setItem("rainfall-guild", e.target.value);
              }}
            >
              {!guild && <option>No servers available</option>}
              {session.guilds.map((g) => (
                <option value={g.id} key={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
          <div className="account">
            <Theme />
            <span className="avatar">
              {session.name.charAt(0).toUpperCase()}
            </span>
            <span className="username">{session.name}</span>
            <Control
              icon="logout"
              label="Sign out"
              onClick={() => {
                void api("/api/logout", {
                  method: "POST",
                  headers: { "X-CSRF-Token": session.csrf },
                })
                  .then(() => location.replace("/"))
                  .catch(() => setError("Sign-out failed. Please try again."));
              }}
            />
          </div>
        </header>
        <main className="content">
          {guild ? (
            <Desk key={guild.id} session={session} guild={guild} page={page} />
          ) : page === "docs" || page === "privacy" ? (
            <PublicText page={page} />
          ) : (
            <section className="card">
              <h1>No shared servers</h1>
              <p>
                Install the bot on a server you belong to, then sign in again to
                refresh your server list.
              </p>
              <a className="primary" href="/auth/login">
                Reconnect Discord
              </a>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}

document.documentElement.dataset.theme =
  (localStorage.getItem("rainfall-theme") ??
    localStorage.getItem("sonata-theme")) === "light"
    ? "light"
    : "dark";
createRoot(document.getElementById("root")!).render(<App />);

class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  const raw = await res.text();
  let data: Record<string, unknown> = {};
  if (raw) {
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      if (!res.ok) {
        throw new ApiError(
          res.status,
          "The request failed (" + res.status + "). Please try again.",
        );
      }
      throw new ApiError(res.status, "Invalid response from dashboard server.");
    }
  }
  if (!res.ok) {
    const reqId =
      typeof data.requestId === "string" && data.requestId
        ? " (ref: " + data.requestId.slice(0, 8) + ")"
        : "";
    throw new ApiError(
      res.status,
      (typeof data.error === "string" && data.error
        ? data.error
        : "The request failed. Please try again.") + reqId,
    );
  }
  return data as T;
}

const clock = (ms: number) => {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
};

function Logo() {
  return (
    <a className="logo" href="#player" aria-label="Rainfall Music home">
      <img width="32" height="32" alt="" src="/favicon.svg" />
      Rainfall<span className="logo-dot">.</span>
    </a>
  );
}

function Theme() {
  const [light, setLight] = useState(
    document.documentElement.dataset.theme === "light",
  );
  return (
    <button
      className="icon-btn"
      title={light ? "Switch to dark theme" : "Switch to light theme"}
      aria-label={light ? "Switch to dark theme" : "Switch to light theme"}
      onClick={() => {
        document.documentElement.dataset.theme = light ? "dark" : "light";
        localStorage.setItem("rainfall-theme", light ? "dark" : "light");
        setLight(!light);
      }}
    >
      <Icon name="sun" />
    </button>
  );
}

function Disc({
  track,
  large = false,
}: {
  track?: WebTrack | null;
  large?: boolean;
}) {
  return (
    <div aria-hidden="true" className={"deck " + (large ? "large" : "")}>
      <div className="disc">
        <div className="record-label">
          {track?.artwork && (
            <img alt="" referrerPolicy="no-referrer" src={track.artwork} />
          )}
          <i />
        </div>
      </div>
      <div className="tonearm" />
    </div>
  );
}

function PublicText({ page }: { page: "docs" | "privacy" }) {
  return (
    <article className="card prose">
      <div className="kicker">
        {page === "docs" ? "LISTENER GUIDE" : "DATA CONTROLS"}
      </div>
      <h2>
        {page === "docs" ? "Using your music desk" : "Your listening data"}
      </h2>
      {page === "docs" ? (
        <>
          <h3>Start a session</h3>
          <p>
            Join a Discord voice channel, choose a shared server here, and add a
            song by title, artist, or source URL. The bot joins your voice
            channel when the server allows it.
          </p>
          <h3>Manage the queue</h3>
          <p>
            Open Queue to drag tracks into order or use their move buttons. The
            Discord voice chat panel and this desk control the same player. Your
            server’s DJ roles apply in both places.
          </p>
          <h3>Save music</h3>
          <p>
            Use the heart on a playing track to save it. Open Playlists to
            organize tracks, change visibility, or queue a saved list.
          </p>
          <h3>Connect your server</h3>
          <p>
            A server appears after the bot is installed and your Discord account
            belongs to it. Sign in again after joining another server. Ask the
            server administrator about supported music sources.
          </p>
        </>
      ) : (
        <>
          <h3>What Rainfall Music stores</h3>
          <p>
            The service uses Discord user and server IDs for access, requests,
            playlists, and favorites. Personal listening history and statistics
            are subject to your listening-history preference. The bot does not
            record voice conversations.
          </p>
          <h3>Your account</h3>
          <p>
            Library provides history opt-in, opt-out, a personal data export,
            and deletion. Deleting a library removes its stored personal music
            data. Server queues and administrative records have separate
            retention rules.
          </p>
          <h3>Sign-in and artwork</h3>
          <p>
            Discord supplies your identity and server list. The dashboard
            session expires after eight hours, or when you sign out. Supported
            artwork may load from its provider and disclose your IP address to
            that provider.
          </p>
          <h3>Contact</h3>
          <p>
            Contact the administrator of this self-hosted instance for backup
            retention, access requests, and server-specific policies.
          </p>
        </>
      )}
    </article>
  );
}

function Landing({ page }: { page: Page }) {
  return (
    <div className="public-shell">
      <header className="public-head">
        <Logo />
        <nav>
          <a href="#docs">Guide</a>
          <a href="#privacy">Privacy</a>
          <Theme />
        </nav>
      </header>
      {page === "docs" || page === "privacy" ? (
        <>
          <PublicText page={page} />
          <a href="/auth/login" className="primary">
            Sign in with Discord <Icon name="arrow" />
          </a>
        </>
      ) : (
        <main className="welcome">
          <section>
            <div className="kicker">
              <span className="led" /> DISCORD MUSIC PLAYER
            </div>
            <h1>
              Your listening
              <br />
              <em>room.</em>
            </h1>
            <p>
              Play music with your voice channel. Manage the queue, save your
              favorites, and tune the sound from one shared desk.
            </p>
            <a href="/auth/login" className="primary">
              Sign in with Discord <Icon name="arrow" />
            </a>
          </section>
          <div className="sleeve">
            <Disc large />
            <div className="sleeve-foot">
              <strong>Rainfall Music</strong>
              <span>VOICE CHANNEL PLAYER</span>
            </div>
          </div>
        </main>
      )}
    </div>
  );
}

function Badge({ children }: { children: ReactNode }) {
  return <span className="badge">{children}</span>;
}

function Control({
  label,
  icon,
  disabled,
  onClick,
  primary = false,
}: {
  label: string;
  icon: string;
  disabled?: boolean;
  onClick: () => void;
  primary?: boolean;
}) {
  return (
    <button
      className={primary ? "transport primary" : "icon-btn"}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} />
    </button>
  );
}

function Player({ v, run, busy }: { v: WebView; run: Run; busy: boolean }) {
  const [now, setNow] = useState(Date.now());
  const [query, setQuery] = useState("");
  useEffect(() => {
    setNow(Date.now());
    if (!v.current || v.paused) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [v.current?.id, v.paused, v.sampledAt]);
  const pos = (v.current?.live ? Infinity : v.current?.durationMs) ?? 0;
  const elapsed = Math.min(
    pos,
    v.positionMs + (v.paused ? 0 : Math.max(0, now - v.sampledAt) * v.speed),
  );
  const locked = busy || !v.inVoice;
  return (
    <>
      <div className="player-grid">
        <section className="card player-card">
          <div className="card-top">
            <span className="kicker">
              <span className={"led " + (!v.current ? "off" : "")} /> NOW
              PLAYING
            </span>
            <Badge>{v.voice || "Disconnected"}</Badge>
          </div>
          <div className="track-hero">
            <Disc track={v.current} />
            <div>
              <div className="kicker muted">
                {v.current?.source || "PLAYER IDLE"}
              </div>
              <h2>{v.current?.title || "Ready when you are"}</h2>
              <p>{v.current?.artist || "Add a track to start the session."}</p>
            </div>
          </div>
          <progress
            aria-label="Track progress"
            max={v.current?.durationMs || 1}
            value={v.current?.live ? 0 : elapsed}
          />
          <div className="time">
            <span>{clock(elapsed)}</span>
            <span>
              {v.current?.live ? "LIVE" : clock(v.current?.durationMs ?? 0)}
            </span>
          </div>
          <div className="transport-bar">
            <Control
              label="Favorite current track"
              icon="heart"
              disabled={!v.current || busy}
              onClick={() => void run("favorite")}
            />
            <div className="play-keys">
              <Control
                label="Previous track"
                icon="previous"
                disabled={locked || !v.history.length}
                onClick={() => void run("previous")}
              />
              <Control
                primary
                label={v.paused ? "Resume" : "Pause"}
                icon={v.paused ? "play" : "pause"}
                disabled={locked || !v.current}
                onClick={() => void run(v.paused ? "resume" : "pause")}
              />
              <Control
                label="Skip track"
                icon="skip"
                disabled={locked || !v.current}
                onClick={() => void run("skip")}
              />
            </div>
            <span className="vol">
              <Icon name="volume" />
              {v.volume}%
            </span>
          </div>
        </section>
        <aside className="card">
          <div className="card-top">
            <h3>Up next</h3>
            <Badge>{v.queueSize}</Badge>
          </div>
          {v.queue.length ? (
            <ol className="next-list">
              {v.queue.slice(0, 5).map((t, i) => (
                <li key={t.id}>
                  <span className="ordinal">
                    {String(i + 1).padStart(2, "0")}
                  </span>
                  <span>
                    <strong>{t.title}</strong>
                    <small>{t.artist}</small>
                  </span>
                  <span className="duration">
                    {t.live ? "Live" : clock(t.durationMs)}
                  </span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="empty">
              Your next tracks will appear here as listeners add requests.
            </p>
          )}
          <a className="text-link" href="#queue">
            Open queue <Icon name="arrow" />
          </a>
        </aside>
      </div>
      <section className="card add-card">
        <div>
          <h3>Add music</h3>
          <p>Search for a song or paste a supported link.</p>
        </div>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (await run("play", { query })) setQuery("");
          }}
        >
          <input
            aria-label="Track title, artist or URL"
            placeholder="Track title, artist or URL"
            value={query}
            maxLength={1000}
            required
            onChange={(e) => setQuery(e.target.value)}
          />
          <button className="primary" disabled={locked || !query.trim()}>
            <Icon name="plus" /> Add to queue
          </button>
        </form>
      </section>
      {!v.inVoice && (
        <p className="notice">
          Join {v.voice || "a voice channel"} in Discord to control playback.
        </p>
      )}
      <section className="card">
        <div className="card-top">
          <h3>Playback settings</h3>
          <a className="text-link" href="#filters">
            Audio filters <Icon name="arrow" />
          </a>
        </div>
        <div className="quick">
          <Form
            key={v.volume}
            text="Volume"
            unit="%"
            initial={String(v.volume)}
            type="number"
            min={0}
            max={v.settings.maxVolume ?? 100}
            disabled={locked}
            onSave={(value) => run("volume", { value: Number(value) })}
          />
          <Form
            key={v.crossfadeSeconds ?? 0}
            text="Crossfade"
            unit="s"
            initial={String(v.crossfadeSeconds ?? 0)}
            type="number"
            min={0}
            max={15}
            disabled={locked}
            onSave={(value) => run("crossfade", { seconds: Number(value) })}
          />
          <label>
            Repeat
            <select
              disabled={locked}
              value={v.loop}
              onChange={(e) => void run("loop", { mode: e.target.value })}
            >
              <option value="off">Off</option>
              <option value="track">Track</option>
              <option value="queue">Queue</option>
            </select>
          </label>
          <label>
            Autoplay
            <select
              disabled={locked}
              value={String(v.autoplay)}
              onChange={(e) =>
                void run("autoplay", { enabled: e.target.value === "true" })
              }
            >
              <option value="false">Off</option>
              <option value="true">On</option>
            </select>
          </label>
          <label>
            Fair queue
            <select
              disabled={locked}
              value={String(v.fair ?? false)}
              onChange={(e) =>
                void run("fairqueue", { enabled: e.target.value === "true" })
              }
            >
              <option value="false">Off</option>
              <option value="true">On</option>
            </select>
          </label>
          <div className="actions">
            <button
              className="secondary"
              disabled={locked || !v.current}
              onClick={() => void run("restart")}
            >
              Restart
            </button>
            <button
              className="secondary"
              disabled={locked || !v.current}
              onClick={() => void run(v.muted ? "unmute" : "mute")}
            >
              {v.muted ? "Unmute" : "Mute"}
            </button>
            <button
              className="danger"
              disabled={locked || (!v.current && !v.queueSize)}
              onClick={() => void run("stop")}
            >
              Stop
            </button>
          </div>
        </div>
      </section>
    </>
  );
}

function Form({
  text,
  initial = "",
  unit,
  type = "text",
  min,
  max,
  step,
  disabled,
  onSave,
  label = "Save",
}: {
  text: string;
  initial?: string;
  unit?: string;
  type?: string;
  min?: number;
  max?: number;
  step?: string;
  disabled?: boolean;
  onSave: (v: string) => Promise<unknown>;
  label?: string;
}) {
  const [value, setValue] = useState(initial);
  return (
    <form
      className="field-form"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave(value);
      }}
    >
      <label>
        {text}
        {unit ? " (" + unit + ")" : ""}
        <span>
          <input
            type={type}
            value={value}
            required
            min={min}
            max={max}
            step={step}
            maxLength={1000}
            disabled={disabled}
            onChange={(e) => setValue(e.target.value)}
          />
          <button disabled={disabled} className="secondary">
            {label}
          </button>
        </span>
      </label>
    </form>
  );
}

function Queue({
  v,
  run,
  busy,
  onOffset,
}: {
  v: WebView;
  run: Run;
  busy: boolean;
  onOffset: (n: number) => void;
}) {
  const drag = useRef<{ from: number; rev: number } | null>(null);
  const locked = busy || !v.inVoice;
  const move = (from: number, to: number, rev = v.revision) =>
    run("queue move", { from, to, expectedRevision: rev });
  return (
    <section className="card">
      <div className="card-top">
        <h2>
          Upcoming tracks <Badge>{v.queueSize}</Badge>
          {v.queueDurationMs ? <Badge>{clock(v.queueDurationMs)}</Badge> : null}
        </h2>
        <div className="actions">
          <button
            className="secondary"
            disabled={locked || v.queueSize < 2}
            onClick={() => void run("queue shuffle")}
          >
            Shuffle
          </button>
          <button
            className="secondary"
            disabled={locked || v.queueSize < 2}
            onClick={() => void run("queue deduplicate")}
          >
            Deduplicate
          </button>
          <button
            className="secondary"
            disabled={locked || v.queueSize < 2}
            onClick={() => void run("queue sort", { by: "title" })}
          >
            Sort A–Z
          </button>
          <button
            className="secondary"
            disabled={locked}
            onClick={() => void run("queue undo")}
          >
            Undo edit
          </button>
          <button
            className="danger"
            disabled={locked || !v.queueSize}
            onClick={() => {
              if (confirm("Clear all queued tracks?")) void run("queue clear");
            }}
          >
            Clear
          </button>
        </div>
      </div>
      {v.queue.length ? (
        <ol className="queue-list" start={v.queueOffset + 1}>
          {v.queue.map((t, i) => {
            const at = v.queueOffset + i + 1;
            return (
              <li
                key={t.id}
                draggable={!locked}
                onDragStart={() => {
                  drag.current = { from: at, rev: v.revision };
                }}
                onDragEnd={() => {
                  drag.current = null;
                }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const item = drag.current;
                  drag.current = null;
                  if (item && item.from !== at)
                    void move(item.from, at, item.rev);
                }}
              >
                <Icon name="grip" />
                <span className="ordinal">{at}</span>
                <span className="grow">
                  <strong>{t.title}</strong>
                  <small>{t.artist}</small>
                </span>
                <span className="duration">
                  {t.live ? "Live" : clock(t.durationMs)}
                </span>
                <div className="row-tools">
                  <button
                    aria-label={"Play " + t.title + " now"}
                    title="Jump to track"
                    disabled={locked}
                    onClick={() =>
                      void run("queue jump", {
                        index: at,
                        expectedRevision: v.revision,
                      })
                    }
                  >
                    ▶
                  </button>
                  <button
                    aria-label={"Move " + t.title + " up"}
                    disabled={locked || at === 1}
                    onClick={() => void move(at, at - 1)}
                  >
                    ↑
                  </button>
                  <button
                    aria-label={"Move " + t.title + " down"}
                    disabled={locked || at === v.queueSize}
                    onClick={() => void move(at, at + 1)}
                  >
                    ↓
                  </button>
                  <button
                    aria-label={"Remove " + t.title}
                    disabled={locked}
                    onClick={() =>
                      void run("queue remove", {
                        index: at,
                        expectedRevision: v.revision,
                      })
                    }
                  >
                    ×
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="empty">The queue is empty. Add a song from the Player.</p>
      )}
      {v.queueSize > 50 && (
        <div className="pagination">
          <button
            disabled={!v.queueOffset}
            onClick={() => onOffset(v.queueOffset - 50)}
          >
            Previous
          </button>
          <span>
            {v.queueOffset + 1}–{v.queueOffset + v.queue.length} of{" "}
            {v.queueSize}
          </span>
          <button
            disabled={v.queueOffset + 50 >= v.queueSize}
            onClick={() => onOffset(v.queueOffset + 50)}
          >
            Next
          </button>
        </div>
      )}
    </section>
  );
}

function Result({ reply }: { reply?: Reply }) {
  if (!reply) return null;
  if (!reply.rows?.length) return <p className="result">{reply.message}</p>;
  return (
    <ul className="result-list">
      {reply.rows.map((r, i) => (
        <li key={i}>
          <strong>{r.title ?? r.name ?? r.artist}</strong>
          <small>
            {Object.entries(r)
              .filter(
                ([k]) =>
                  k !== "title" &&
                  k !== "name" &&
                  !(k === "artist" && !r.title),
              )
              .map(([k, val]) =>
                k === "artist" ? String(val) : k + " " + String(val),
              )
              .join(" · ")}
          </small>
        </li>
      ))}
    </ul>
  );
}

function Collection({
  page,
  v,
  run,
  busy,
}: {
  page:
    "library" | "history" | "statistics" | "playlists" | "status" | "operator";
  v: WebView;
  run: Run;
  busy: boolean;
}) {
  const [result, setResult] = useState<Reply>();
  const [name, setName] = useState("");
  const [query, setQuery] = useState("");
  const [period, setPeriod] = useState<"day" | "week" | "month" | "year">(
    "year",
  );
  const [kind, setKind] = useState<"track" | "artist" | "album">("track");
  const [tab, setTab] = useState<string>(
    {
      library: "favorites",
      playlists: "playlist list",
      history: "history",
      statistics: "listeningstats",
      status: "status",
      operator: "dev health",
    }[page],
  );
  const [pageNum, setPageNum] = useState(1);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let live = true;
    setResult(undefined);
    const args: WebAction["args"] = { page: pageNum };
    if (page === "statistics") args.period = period;
    if (page === "library") args.kind = kind;
    void run(tab, args).then((value) => {
      if (live) setResult(value);
    });
    return () => {
      live = false;
    };
  }, [run, tab, pageNum, refresh, page, period, kind]);

  const command = async (cmd: string, args: WebAction["args"] = {}) => {
    const reply = await run(cmd, args);
    if (reply) setResult(reply);
    return reply;
  };

  const choices: Record<string, string[]> = {
    statistics: ["listeningstats", "toptracks", "topartists"],
    status: ["status", "nodeinfo"],
    operator: ["dev health", "dev nodes", "dev metrics", "dev cache"],
  };
  const captions: Record<string, string> = {
    listeningstats: "Listening totals",
    toptracks: "Top tracks",
    topartists: "Top artists",
    status: "Service",
    nodeinfo: "Audio nodes",
    "dev health": "Worker health",
    "dev nodes": "Nodes",
    "dev metrics": "Metrics",
    "dev cache": "Cache",
  };

  return (
    <>
      <section className="card">
        <div className="card-top">
          <h2>{titleFor(page)}</h2>
          <button
            className="secondary"
            disabled={busy}
            onClick={() => setRefresh((n) => n + 1)}
          >
            Refresh
          </button>
        </div>
        {choices[page] && (
          <div className="tabs">
            {choices[page].map((k) => (
              <button
                key={k}
                className={tab === k ? "chosen" : ""}
                onClick={() => setTab(k)}
              >
                {captions[k]}
              </button>
            ))}
          </div>
        )}
        {page === "statistics" && (
          <div className="tabs">
            {(["day", "week", "month", "year"] as const).map((p) => (
              <button
                key={p}
                className={period === p ? "chosen" : ""}
                onClick={() => setPeriod(p)}
              >
                {p.charAt(0).toUpperCase() + p.slice(1)}
              </button>
            ))}
          </div>
        )}
        {page === "library" && (
          <div className="tabs">
            {(["track", "artist", "album"] as const).map((k) => (
              <button
                key={k}
                className={kind === k ? "chosen" : ""}
                onClick={() => {
                  setKind(k);
                  setPageNum(1);
                }}
              >
                {k.charAt(0).toUpperCase() + k.slice(1)}s
              </button>
            ))}
          </div>
        )}
        <Result reply={result} />
        {!result && (
          <p className="empty">
            {busy ? "Loading…" : "No results to display."}
          </p>
        )}
        {(page === "library" || page === "playlists") && (
          <div className="pagination">
            <button
              disabled={busy || pageNum === 1}
              onClick={() => setPageNum((n) => n - 1)}
            >
              Previous
            </button>
            <span>Page {pageNum}</span>
            <button
              disabled={busy || !result?.rows?.length}
              onClick={() => setPageNum((n) => n + 1)}
            >
              Next
            </button>
          </div>
        )}
      </section>
      {page === "playlists" && (
        <section className="card">
          <h3>Manage a playlist</h3>
          <div className="form-stack">
            <label>
              Playlist name
              <input
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <div className="actions">
              {["Create", "View", "Play", "Share", "Delete"].map((word) => (
                <button
                  className="secondary"
                  key={word}
                  disabled={
                    !name.trim() || busy || (word === "Play" && !v.inVoice)
                  }
                  onClick={() => {
                    if (word !== "Delete" || confirm("Delete this playlist?"))
                      void command("playlist " + word.toLowerCase(), { name });
                  }}
                >
                  {word}
                </button>
              ))}
              <button
                className="secondary"
                disabled={!name.trim() || busy}
                onClick={async () => {
                  const r = await command("playlist export", { name });
                  if (r?.download !== undefined) {
                    const href = URL.createObjectURL(
                      new Blob([JSON.stringify(r.download, null, 2)], {
                        type: "application/json",
                      }),
                    );
                    const a = document.createElement("a");
                    a.href = href;
                    a.download = name.replace(/[^a-z0-9_-]/gi, "_") + ".json";
                    a.click();
                    setTimeout(() => URL.revokeObjectURL(href), 1000);
                  }
                }}
              >
                Export
              </button>
            </div>
            <label>
              Track title or URL
              <input
                maxLength={1000}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <div className="actions">
              <button
                className="primary"
                disabled={busy || !name.trim() || !query.trim()}
                onClick={() => void command("playlist add", { name, query })}
              >
                Add track
              </button>
              <button
                className="secondary"
                disabled={busy || !name.trim()}
                onClick={() =>
                  void command("playlist privacy", { name, public: true })
                }
              >
                Make public
              </button>
              <button
                className="secondary"
                disabled={busy || !name.trim()}
                onClick={() =>
                  void command("playlist privacy", { name, public: false })
                }
              >
                Make private
              </button>
            </div>
          </div>
        </section>
      )}
      {page === "library" && (
        <section className="card">
          <h3>Personal data</h3>
          <p>
            Manage listening history, export a copy of your library, or delete
            your personal music data.
          </p>
          <div className="actions">
            <button
              className="secondary"
              disabled={busy}
              onClick={() => void command("privacy optin")}
            >
              Enable history
            </button>
            <button
              className="secondary"
              disabled={busy}
              onClick={() => void command("privacy optout")}
            >
              Disable history
            </button>
            <button
              className="secondary"
              disabled={busy}
              onClick={async () => {
                const r = await command("privacy export");
                if (r?.download !== undefined) {
                  const href = URL.createObjectURL(
                    new Blob([JSON.stringify(r.download, null, 2)], {
                      type: "application/json",
                    }),
                  );
                  const a = document.createElement("a");
                  a.href = href;
                  a.download = "rainfall-personal-data.json";
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(href), 1000);
                }
              }}
            >
              Export data
            </button>
            <button
              className="danger"
              disabled={busy}
              onClick={() => {
                if (
                  confirm(
                    "Permanently delete your personal Rainfall Music data?",
                  )
                )
                  void command("privacy delete", { confirm: true });
              }}
            >
              Delete data
            </button>
          </div>
        </section>
      )}
      {page === "operator" && (
        <section className="card">
          <h3>Operations</h3>
          <div className="actions">
            <button
              className="secondary"
              disabled={busy}
              onClick={() => void command("dev reload")}
            >
              Reload active players
            </button>
            {[true, false].map((on) => (
              <button
                key={String(on)}
                className="secondary"
                disabled={busy}
                onClick={() => {
                  if (
                    confirm((on ? "Enable" : "Disable") + " maintenance mode?")
                  )
                    void command("dev maintenance", { enabled: on });
                }}
              >
                {on ? "Enable" : "Disable"} maintenance
              </button>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
