import type { Credit } from "../engine/catalog.js";
import { parseSpotifyTarget } from "../engine/spotify.js";
import { PublicError } from "./contracts.js";

export interface PlaylistImportItem {
  query?: string;
  credit?: Credit & { album?: string };
}

export interface ParsedPlaylistImport {
  format: "csv" | "txt" | "json";
  items: PlaylistImportItem[];
}

const MAX_IMPORT_BYTES = 262_144;
const DEFAULT_MAX_ENTRIES = 200;

function normalizeHeader(cell: string): string {
  return cell
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function detectDelimiter(headerLine: string): string {
  const counts = [
    [",", (headerLine.match(/,/g) ?? []).length],
    ["\t", (headerLine.match(/\t/g) ?? []).length],
    [";", (headerLine.match(/;/g) ?? []).length],
  ] as const;
  let best = ",";
  let bestCount = counts[0][1];
  for (const [sep, n] of counts) {
    if (n > bestCount) {
      best = sep;
      bestCount = n;
    }
  }
  return best;
}

function parseDelimitedRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(cell.trim());
      cell = "";
      continue;
    }
    if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some((v) => v.length > 0)) rows.push(row);
      row = [];
      cell = "";
      continue;
    }
    if (ch === "\n") {
      row.push(cell.trim());
      if (row.some((v) => v.length > 0)) rows.push(row);
      row = [];
      cell = "";
      continue;
    }
    cell += ch;
  }
  row.push(cell.trim());
  if (row.some((v) => v.length > 0)) rows.push(row);
  return rows;
}

function parseDurationMs(
  raw: string | undefined,
  headerNorm: string,
): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const clock = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (clock) {
    if (clock[3] !== undefined) {
      const secs =
        Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
      return secs * 1000;
    }
    const secs = Number(clock[1]) * 60 + Number(clock[2]);
    return secs * 1000;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  if (
    headerNorm.includes("sec") ||
    (num < 1200 && !headerNorm.includes("ms"))
  ) {
    return Math.round(num * 1000);
  }
  return Math.round(num);
}

const TITLE_HEADERS = new Set([
  "trackname",
  "title",
  "song",
  "songname",
  "name",
  "track",
  "tracktitle",
]);
const ARTIST_HEADERS = new Set([
  "artistname",
  "artistnames",
  "artists",
  "artist",
  "creator",
  "performer",
  "channel",
  "author",
]);
const ALBUM_HEADERS = new Set(["albumname", "album"]);
const ISRC_HEADERS = new Set(["isrc", "isrccode"]);
const DURATION_HEADERS = new Set([
  "trackdurationms",
  "durationms",
  "duration",
  "durationsec",
  "durationseconds",
  "lengthms",
  "length",
]);
const URL_HEADERS = new Set([
  "trackuri",
  "spotifyuri",
  "uri",
  "url",
  "trackurl",
  "spotifyurl",
  "link",
]);

function looksLikeCsvHeader(firstLine: string): boolean {
  const sep = detectDelimiter(firstLine);
  const cols = parseDelimitedRows(firstLine, sep)[0] ?? [];
  if (cols.length < 2) return false;
  const norms = cols.map(normalizeHeader);
  return (
    norms.some((n) => TITLE_HEADERS.has(n) || URL_HEADERS.has(n)) &&
    norms.some(
      (n) =>
        ARTIST_HEADERS.has(n) ||
        ISRC_HEADERS.has(n) ||
        DURATION_HEADERS.has(n) ||
        ALBUM_HEADERS.has(n) ||
        URL_HEADERS.has(n),
    )
  );
}

function normalizeTrackUri(raw: string): string {
  const sp = parseSpotifyTarget(raw);
  if (sp) return sp.canonicalUrl;
  return raw;
}

function parseCsvItems(text: string, maxEntries: number): PlaylistImportItem[] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const sep = detectDelimiter(firstLine);
  const rows = parseDelimitedRows(text, sep);
  if (!rows.length) return [];

  const headerNorms = rows[0]!.map(normalizeHeader);
  const hasHeader = headerNorms.some(
    (n) => TITLE_HEADERS.has(n) || ARTIST_HEADERS.has(n) || URL_HEADERS.has(n),
  );
  const idx = {
    title: hasHeader ? headerNorms.findIndex((n) => TITLE_HEADERS.has(n)) : 0,
    artist: hasHeader ? headerNorms.findIndex((n) => ARTIST_HEADERS.has(n)) : 1,
    album: hasHeader ? headerNorms.findIndex((n) => ALBUM_HEADERS.has(n)) : -1,
    isrc: hasHeader ? headerNorms.findIndex((n) => ISRC_HEADERS.has(n)) : -1,
    duration: hasHeader
      ? headerNorms.findIndex((n) => DURATION_HEADERS.has(n))
      : -1,
    url: hasHeader ? headerNorms.findIndex((n) => URL_HEADERS.has(n)) : -1,
  };
  const startRow = hasHeader ? 1 : 0;
  const out: PlaylistImportItem[] = [];

  for (let r = startRow; r < rows.length && out.length < maxEntries; r++) {
    const cols = rows[r]!;
    const title = idx.title >= 0 ? (cols[idx.title] ?? "").trim() : "";
    const artistRaw = idx.artist >= 0 ? (cols[idx.artist] ?? "").trim() : "";
    // Exportify joins multiple artists with ";" or ","; preserve clean readable artist names.
    const artist = artistRaw.includes(";")
      ? artistRaw
          .split(";")
          .map((x) => x.trim())
          .filter(Boolean)
          .join(", ")
      : artistRaw;
    const album = idx.album >= 0 ? (cols[idx.album] ?? "").trim() : "";
    const isrcRaw = idx.isrc >= 0 ? (cols[idx.isrc] ?? "").trim() : "";
    const isrc = /^[A-Za-z]{2}[A-Za-z0-9-]{10,}$/.test(isrcRaw)
      ? isrcRaw.replace(/-/g, "").toUpperCase()
      : undefined;
    const length =
      idx.duration >= 0
        ? parseDurationMs(
            cols[idx.duration],
            headerNorms[idx.duration] ?? "duration",
          )
        : undefined;
    const urlRaw = idx.url >= 0 ? (cols[idx.url] ?? "").trim() : "";

    if (title && artist) {
      out.push({
        credit: {
          title: title.slice(0, 300),
          artist: artist.slice(0, 200),
          ...(album ? { album: album.slice(0, 300) } : {}),
          ...(isrc ? { isrc } : {}),
          ...(length ? { length } : {}),
        },
      });
      continue;
    }
    if (urlRaw) {
      out.push({ query: normalizeTrackUri(urlRaw) });
      continue;
    }
    if (title) {
      out.push({ query: title.slice(0, 250) });
    }
  }
  return out;
}

function cleanTxtLine(rawLine: string): string | undefined {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith("#")) return undefined;
  const sp = parseSpotifyTarget(trimmed);
  if (sp) return sp.canonicalUrl;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  // Strip optional track list prefixes ("1. ", "02) ", "- ", "* ")
  const stripped = trimmed
    .replace(/^\d{1,3}[.)]\s+/, "")
    .replace(/^[-*\u2022]\s+/, "")
    .trim();
  if (!stripped) return undefined;
  return stripped.slice(0, 250);
}

function parseJsonItems(
  text: string,
  maxEntries: number,
): PlaylistImportItem[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PublicError("Invalid JSON playlist export.");
  }
  const entries = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? ((raw as { tracks?: unknown[]; items?: unknown[] }).tracks ??
        (raw as { items?: unknown[] }).items)
      : undefined;
  if (!Array.isArray(entries)) {
    throw new PublicError("Invalid playlist export.");
  }
  const out: PlaylistImportItem[] = [];
  for (const entry of entries) {
    if (out.length >= maxEntries) break;
    if (typeof entry === "string") {
      const cleaned = cleanTxtLine(entry);
      if (cleaned) out.push({ query: cleaned });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as {
      url?: unknown;
      uri?: unknown;
      title?: unknown;
      name?: unknown;
      artist?: unknown;
      artists?: unknown;
      isrc?: unknown;
      durationMs?: unknown;
      duration_ms?: unknown;
      length?: unknown;
    };
    const title =
      typeof obj.title === "string"
        ? obj.title.trim()
        : typeof obj.name === "string"
          ? obj.name.trim()
          : "";
    const artist =
      typeof obj.artist === "string"
        ? obj.artist.trim()
        : Array.isArray(obj.artists)
          ? obj.artists
              .map((a) =>
                typeof a === "string"
                  ? a
                  : a &&
                      typeof a === "object" &&
                      "name" in a &&
                      typeof (a as { name?: unknown }).name === "string"
                    ? (a as { name: string }).name
                    : "",
              )
              .filter(Boolean)
              .join(", ")
          : "";
    const rawUrl =
      typeof obj.url === "string"
        ? obj.url.trim()
        : typeof obj.uri === "string"
          ? obj.uri.trim()
          : "";
    if (title && artist) {
      const isrc =
        typeof obj.isrc === "string"
          ? obj.isrc.replace(/-/g, "").toUpperCase()
          : undefined;
      const lenCandidate = obj.durationMs ?? obj.duration_ms ?? obj.length;
      const length =
        typeof lenCandidate === "number" && Number.isFinite(lenCandidate)
          ? Math.round(lenCandidate)
          : undefined;
      out.push({
        credit: {
          title: title.slice(0, 300),
          artist: artist.slice(0, 200),
          ...(isrc ? { isrc } : {}),
          ...(length && length > 0 ? { length } : {}),
        },
      });
    } else if (rawUrl) {
      out.push({ query: normalizeTrackUri(rawUrl) });
    } else if (title) {
      out.push({ query: title.slice(0, 250) });
    }
  }
  return out;
}

export function parsePlaylistImport(
  rawText: string,
  opts?: {
    maxEntries?: number;
    formatHint?: "csv" | "txt" | "json" | "auto";
  },
): ParsedPlaylistImport {
  if (typeof rawText !== "string") {
    throw new PublicError("Provide a valid CSV, TXT, or JSON playlist.");
  }
  const strippedBom = rawText.replace(/^\uFEFF/, "");
  if (Buffer.byteLength(strippedBom, "utf8") > MAX_IMPORT_BYTES) {
    throw new PublicError(
      "Playlist import is too large (maximum 256 KiB per import).",
    );
  }
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(strippedBom)) {
    throw new PublicError(
      "Playlist file contains unsupported binary or control characters.",
    );
  }
  const trimmed = strippedBom.trim();
  if (!trimmed) {
    throw new PublicError("No tracks found in playlist import.");
  }
  if (/^<(?:!doctype|html|head|body|script|xml)/i.test(trimmed)) {
    throw new PublicError(
      "HTML or web pages cannot be imported as a playlist. Upload a .csv or .txt file.",
    );
  }

  const maxEntries = Math.max(
    1,
    Math.min(250, opts?.maxEntries ?? DEFAULT_MAX_ENTRIES),
  );
  const hint = opts?.formatHint ?? "auto";

  if (
    hint === "json" ||
    (hint === "auto" && (trimmed.startsWith("[") || trimmed.startsWith("{")))
  ) {
    const items = parseJsonItems(trimmed, maxEntries);
    if (!items.length) {
      throw new PublicError("No tracks found in playlist export.");
    }
    return { format: "json", items };
  }

  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? "";
  if (hint === "csv" || (hint === "auto" && looksLikeCsvHeader(firstLine))) {
    const items = parseCsvItems(trimmed, maxEntries);
    if (!items.length) {
      throw new PublicError("No tracks found in CSV playlist.");
    }
    return { format: "csv", items };
  }

  const lines = trimmed.split(/\r?\n/);
  const items: PlaylistImportItem[] = [];
  for (const line of lines) {
    if (items.length >= maxEntries) break;
    const cleaned = cleanTxtLine(line);
    if (cleaned) items.push({ query: cleaned });
  }
  if (!items.length) {
    throw new PublicError("No tracks found in playlist text.");
  }
  return { format: "txt", items };
}
