import { PublicError } from "../../packages/core/contracts.js";

const MAX_PLAYLIST_FILE_BYTES = 262_144;
const ALLOWED_DISCORD_CDN_HOSTS = new Set([
  "cdn.discordapp.com",
  "media.discordapp.net",
]);

export function playlistAttachmentFormat(
  filename?: string | null,
): "csv" | "txt" | "json" | undefined {
  const lower = (filename ?? "").toLowerCase();
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".txt")) return "txt";
  if (lower.endsWith(".json")) return "json";
  return undefined;
}

export function isAudioAttachmentName(filename?: string | null): boolean {
  return /\.(mp3|wav|flac|ogg|aac|m4a)$/i.test(filename ?? "");
}

export async function downloadPlaylistAttachment(
  attachment: {
    name?: string | null;
    size?: number | null;
    url: string;
  },
  fetchFn: typeof fetch = fetch,
): Promise<{ content: string; format: "csv" | "txt" | "json" }> {
  const format = playlistAttachmentFormat(attachment.name);
  if (!format) {
    throw new PublicError(
      "Attach a .csv, .txt, or .json playlist file (or an MP3/WAV/FLAC/OGG/AAC/M4A audio file).",
    );
  }
  if (
    typeof attachment.size === "number" &&
    attachment.size > MAX_PLAYLIST_FILE_BYTES
  ) {
    throw new PublicError("Playlist file exceeds the 256 KiB size limit.");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(attachment.url);
  } catch {
    throw new PublicError("Invalid playlist attachment URL.");
  }
  if (
    parsedUrl.protocol !== "https:" ||
    !ALLOWED_DISCORD_CDN_HOSTS.has(parsedUrl.hostname.toLowerCase())
  ) {
    throw new PublicError(
      "Playlist attachments must be hosted on Discord CDN.",
    );
  }

  const res = await fetchFn(parsedUrl.href, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new PublicError("Unable to download the attached playlist file.");
  }
  const reader = res.body?.getReader();
  if (!reader) {
    throw new PublicError("Attached playlist file is empty.");
  }
  let total = 0;
  const chunks: Uint8Array[] = [];
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.length;
    if (total > MAX_PLAYLIST_FILE_BYTES) {
      await reader.cancel();
      throw new PublicError("Playlist file exceeds the 256 KiB size limit.");
    }
    chunks.push(part.value);
  }
  const content = Buffer.concat(chunks).toString("utf8");
  if (!content.trim()) {
    throw new PublicError("Attached playlist file is empty.");
  }
  return { content, format };
}
