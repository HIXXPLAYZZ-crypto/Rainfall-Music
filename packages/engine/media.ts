import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  mkdir,
  open,
  readdir,
  stat,
  unlink,
  utimes,
  link,
} from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { isIP } from "node:net";
import path from "node:path";
import ipaddr from "ipaddr.js";

export interface MediaOptions {
  directory: string;
  nodeDirectory: string;
  maxBytes?: number;
  maxDiskBytes?: number;
}
export function checkedUrl(raw: string): URL {
  if (raw.length > 4096 || /[\x00-\x20\\]/.test(raw))
    throw new Error("Invalid media address.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Provide a complete HTTPS media address.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    url.hash ||
    !url.hostname.includes(".") ||
    url.hostname.endsWith(".") ||
    /(?:^|\.)(localhost|local|internal|test|invalid|onion|home|arpa)$/i.test(
      url.hostname,
    ) ||
    isIP(url.hostname.replace(/^\[|\]$/g, ""))
  )
    throw new Error("Only public HTTPS hostnames on port 443 are allowed.");
  return url;
}
export function publicAddress(ip: string): boolean {
  if (!ipaddr.isValid(ip)) return false;
  const addr = ipaddr.parse(ip);
  if (addr.range() !== "unicast") return false;
  // Only global unicast IPv6; decline transition, translation, and special-use prefixes.
  if (addr.kind() === "ipv6") {
    const v6 = addr as ipaddr.IPv6;
    return (
      v6.match(ipaddr.parse("2000::") as ipaddr.IPv6, 3) &&
      !v6.match(ipaddr.parse("2001::") as ipaddr.IPv6, 23) &&
      !v6.match(ipaddr.parse("2002::") as ipaddr.IPv6, 16) &&
      !v6.match(ipaddr.parse("3fff::") as ipaddr.IPv6, 20)
    );
  }
  return true;
}

async function fetchPinned(
  url: URL,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  // Validate all answers and connect to one vetted literal; no second DNS lookup.
  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((a) => !publicAddress(a.address)))
    throw new Error("The media host resolved to a restricted address.");
  const target = addresses.find((a) => a.family === 4) ?? addresses[0]!;
  return new Promise((resolve, reject) => {
    const req = get(
      {
        hostname: target.address,
        family: target.family,
        port: 443,
        path: url.pathname + url.search,
        servername: url.hostname,
        headers: {
          host: url.hostname,
          accept: "audio/*,application/octet-stream",
          "accept-encoding": "identity",
        },
        agent: false,
        signal,
      },
      resolve,
    );
    req.once("error", () =>
      reject(new Error("The media host could not be reached securely.")),
    );
  });
}
export function parseManifest(body: string, base: URL): string[] {
  if (/^#EXT-X-/im.test(body))
    throw new Error("This HLS stream requires a supported native source.");
  const stripped = body.replace(/^\uFEFF/, "");
  let lines: string[];
  if (/\.pls$/i.test(base.pathname) || /^\[playlist\]/im.test(stripped)) {
    lines = stripped
      .split(/\r?\n/)
      .map((l) => l.trim())
      .flatMap((l) => {
        const m = /^File\d+=(.+)$/i.exec(l);
        return m ? [m[1]!.trim()] : [];
      })
      .filter(Boolean);
  } else {
    lines = stripped
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
  }
  if (!lines.length || lines.length > 8)
    throw new Error(
      "Playlist manifests support between one and eight media URLs.",
    );
  return lines.map((line) => {
    const url = checkedUrl(new URL(line, base).href);
    if (/\.(m3u8?|pls)$/i.test(url.pathname))
      throw new Error("Nested playlists are unsupported.");
    return url.href;
  });
}
export function audioExtension(data: Buffer): string | undefined {
  if (data.length < 12) return undefined;
  if (data.toString("ascii", 0, 4) === "fLaC") return "flac";
  if (
    data.toString("ascii", 0, 4) === "RIFF" &&
    data.toString("ascii", 8, 12) === "WAVE"
  )
    return "wav";
  if (data.toString("ascii", 0, 4) === "OggS") return "ogg";
  if (
    data.toString("ascii", 4, 8) === "ftyp" &&
    /^(M4A |isom|mp4[12]|iso2|dash)$/.test(data.toString("ascii", 8, 12))
  )
    return "m4a";
  if (data[0] === 0xff && (data[1]! & 0xf6) === 0xf0) return "aac";
  if (
    data.toString("ascii", 0, 3) === "ID3" ||
    (data[0] === 255 &&
      (data[1]! & 0xe0) === 0xe0 &&
      ((data[1]! >> 1) & 3) !== 0)
  )
    return "mp3";
  return undefined;
}
/** A content-addressed local spool. Lavalink only sees a server-generated pathname. */
export class MediaStore {
  private active = 0;
  private readonly maxBytes: number;
  private readonly maxDiskBytes: number;
  constructor(private readonly options: MediaOptions) {
    this.maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
    this.maxDiskBytes = options.maxDiskBytes ?? 1024 ** 3;
    if (this.maxBytes <= 0 || this.maxDiskBytes < this.maxBytes)
      throw new Error("Invalid media spool limits.");
  }
  async acquire(raw: string): Promise<string> {
    if (this.active >= 3)
      throw new Error("The media downloader is busy. Try again shortly.");
    this.active++;
    try {
      return await this.download(checkedUrl(raw));
    } finally {
      this.active--;
    }
  }
  async manifest(raw: string): Promise<string[]> {
    if (this.active >= 3)
      throw new Error("The media downloader is busy. Try again shortly.");
    this.active++;
    try {
      let url = checkedUrl(raw);
      const signal = AbortSignal.timeout(10000);
      for (let step = 0; step < 4; step++) {
        const res = await fetchPinned(url, signal);
        try {
          if (
            [301, 302, 303, 307, 308].includes(res.statusCode ?? 0) &&
            res.headers.location
          ) {
            url = checkedUrl(new URL(res.headers.location, url).href);
            continue;
          }
          if (res.statusCode !== 200)
            throw new Error("The playlist is unavailable.");
          const parts: Buffer[] = [];
          let total = 0;
          for await (const value of res) {
            const b = Buffer.isBuffer(value) ? value : Buffer.from(value);
            total += b.length;
            if (total > 32768) throw new Error("The playlist exceeds 32 KiB.");
            parts.push(b);
          }
          if (!res.complete)
            throw new Error("The playlist download was incomplete.");
          return parseManifest(Buffer.concat(parts).toString("utf8"), url);
        } finally {
          res.destroy();
        }
      }
      throw new Error("The playlist server returned too many redirects.");
    } finally {
      this.active--;
    }
  }
  private async download(initial: URL): Promise<string> {
    const { directory, nodeDirectory } = this.options;
    await mkdir(directory, { recursive: true });
    let size = 0;
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.length > 8192)
      throw new Error("The media spool requires operator cleanup.");
    for (const entry of entries) {
      if (entry.isFile())
        size += (
          await stat(path.join(directory, entry.name)).catch(
            (e: NodeJS.ErrnoException) => {
              if (e.code === "ENOENT") return { size: 0 };
              throw e;
            },
          )
        ).size;
    }
    if (size + 3 * this.maxBytes > this.maxDiskBytes)
      throw new Error("The media spool is full.");
    let url = initial;
    const signal = AbortSignal.timeout(20000);
    for (let redirects = 0; redirects <= 3; redirects++) {
      const res = await fetchPinned(url, signal);
      try {
        const status = res.statusCode ?? 0;
        if (
          [301, 302, 303, 307, 308].includes(status) &&
          res.headers.location
        ) {
          url = checkedUrl(new URL(res.headers.location, url).href);
          continue;
        }
        if (status !== 200)
          throw new Error("The media server did not return a complete file.");
        if (
          res.headers["content-encoding"] &&
          res.headers["content-encoding"] !== "identity"
        )
          throw new Error("Compressed downloads are unsupported.");
        if (Number(res.headers["content-length"] ?? 0) > this.maxBytes)
          throw new Error("The attachment exceeds the media limit.");
        const temp = path.join(directory, "." + randomUUID() + ".part");
        const fd = await open(temp, "wx", 0o644);
        try {
          const hash = createHash("sha256");
          let prefix = Buffer.alloc(0),
            length = 0;
          for await (const value of res) {
            const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
            length += chunk.length;
            if (length > this.maxBytes)
              throw new Error("The attachment exceeds the media limit.");
            if (prefix.length < 16)
              prefix = Buffer.concat([
                prefix,
                chunk.subarray(0, 16 - prefix.length),
              ]);
            if (prefix.length >= 16 && !audioExtension(prefix))
              throw new Error("Unsupported media container.");
            hash.update(chunk);
            await fd.writeFile(chunk);
          }
          const ext = audioExtension(prefix);
          if (!ext || !res.complete)
            throw new Error("Incomplete or unsupported audio file.");
          await fd.close();
          const name = hash.digest("hex") + "." + ext;
          const destination = path.join(directory, name);
          try {
            await link(temp, destination);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          }
          await utimes(destination, new Date(), new Date());
          return nodeDirectory.endsWith("/")
            ? nodeDirectory + name
            : nodeDirectory + "/" + name;
        } finally {
          await fd.close();
          await unlink(temp);
        }
      } finally {
        res.destroy();
      }
    }
    throw new Error("The media server returned too many redirects.");
  }
}
