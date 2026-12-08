import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { PublicError } from "./contracts.js";
const song = z.object({
  title: z.string().max(500),
  artist: z.string().max(500),
  attribution: z.string().min(1).max(400),
  text: z.string().max(64000).optional(),
  lines: z
    .array(
      z.object({
        atMs: z.number().int().nonnegative(),
        text: z.string().max(500),
      }),
    )
    .max(1500)
    .optional(),
});
export const songKey = (artist: string, title: string) =>
  createHash("sha256")
    .update(artist.trim().toLowerCase() + "\n" + title.trim().toLowerCase())
    .digest("hex");
export async function lyrics(
  artist: string,
  title: string,
  page: number,
  position: number,
  config: {
    endpoint?: string;
    token?: string;
    directory?: string;
    cache?: {
      key(key: string): Promise<string | null>;
      put(key: string, value: string, ttl: number): Promise<void>;
    };
  },
) {
  const hash = songKey(artist, title);
  const cacheKey = "lyrics:" + hash;
  let doc: unknown;
  let fromCache = false;
  if (config.cache) {
    try {
      const cached = await config.cache.key(cacheKey);
      if (cached) {
        doc = JSON.parse(cached);
        fromCache = true;
      }
    } catch {
      doc = undefined;
    }
  }
  if (!doc && config.directory) {
    try {
      doc = JSON.parse(
        await readFile(path.join(config.directory, hash + ".json"), "utf8"),
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  if (!doc && config.endpoint) {
    const url = new URL(config.endpoint);
    url.searchParams.set("artist", artist);
    url.searchParams.set("title", title);
    const res = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(4000),
      headers: config.token ? { Authorization: "Bearer " + config.token } : {},
    });
    if (res.ok && res.body) {
      const parts: Uint8Array[] = [];
      let bytes = 0;
      for await (const part of res.body) {
        bytes += part.byteLength;
        if (bytes > 96000)
          throw new PublicError("Lyrics response exceeds the display limit.");
        parts.push(part);
      }
      doc = JSON.parse(Buffer.concat(parts).toString("utf8"));
    } else if (res.status !== 404)
      throw new PublicError("Lyrics provider is unavailable.");
  }
  const match = song.safeParse(doc);
  if (!match.success || songKey(match.data.artist, match.data.title) !== hash) {
    throw new PublicError(
      "No authorized lyrics are available for this recording.",
    );
  }
  if (!fromCache && config.cache) {
    await config.cache
      .put(cacheKey, JSON.stringify(match.data), 3600)
      .catch(() => {});
  }
  const item = match.data;
  const lines = item.lines?.map((x) => x.text) ?? item.text?.split("\n");
  if (!lines?.length) throw new PublicError("This recording has no lyrics.");
  const pages: string[] = [];
  let buffer = "";
  let activePage = 0;
  const currentLine =
    item.lines?.findLastIndex((x) => x.atMs <= position) ?? -1;
  for (const [index, rawLine] of lines.entries()) {
    const line =
      item.lines && index === currentLine && position > 0
        ? "▶ **" + rawLine + "**"
        : rawLine;
    for (let start = 0; start < Math.max(1, line.length); start += 1100) {
      const part = line.slice(start, start + 1100);
      if (buffer.length + part.length > 1200) {
        pages.push(buffer);
        buffer = "";
      }
      if (index === currentLine) activePage = pages.length;
      buffer += part + "\n";
    }
  }
  if (buffer) pages.push(buffer);
  const selected = page === 0 ? activePage : page - 1;
  if (!pages[selected]) throw new PublicError("Lyrics page is out of range.");
  return {
    message:
      pages[selected] +
      "\n" +
      item.attribution +
      " · " +
      (selected + 1) +
      "/" +
      pages.length,
  };
}
