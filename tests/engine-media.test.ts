import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
const net = vi.hoisted(() => ({ dns: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: net.dns }));
vi.mock("node:https", () => ({ get: net.get }));
import { MediaStore } from "../packages/engine/media.js";

function response(
  statusCode: number,
  headers: Record<string, string>,
  body: Buffer[],
  complete = true,
) {
  return Object.assign(Readable.from(body), { statusCode, headers, complete });
}
describe("direct media ingress against a simulated TLS transport", () => {
  let dir: string, media: MediaStore;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "sonata-media-test-"));
    media = new MediaStore({
      directory: dir,
      nodeDirectory: "/media",
      maxBytes: 256,
      maxDiskBytes: 4096,
    });
    net.dns.mockReset().mockResolvedValue([{ address: "1.1.1.1", family: 4 }]);
    net.get.mockReset();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const feed = (...queue: ReturnType<typeof response>[]) => {
    net.get.mockImplementation((_opt, callback) => {
      const stream = queue.shift();
      if (!stream) throw Error("Unexpected request");
      callback(stream);
      return new EventEmitter();
    });
  };
  it("pins the vetted address, retains TLS hostname validation, joins chunks and deduplicates identical bytes", async () => {
    const wave = Buffer.from("RIFFxxxxWAVExxxxxxxxxx");
    feed(
      response(200, {}, [wave.subarray(0, 5), wave.subarray(5)]),
      response(200, {}, [wave]),
    );
    const p = await media.acquire("https://audio.example.com/media.wav");
    expect(p).toMatch(/^\/media\/[a-f\d]{64}\.wav$/);
    const opt = net.get.mock.calls[0]![0];
    expect(opt.hostname).toBe("1.1.1.1");
    expect(opt.servername).toBe("audio.example.com");
    expect(opt.headers.host).toBe("audio.example.com");
    expect(opt.agent).toBe(false);
    expect(await media.acquire("https://audio.example.com/other.wav")).toBe(p);
    expect(await readdir(dir)).toHaveLength(1);
    expect(await readFile(path.join(dir, path.basename(p)))).toEqual(wave);
  });
  it("revalidates each redirect and aborts on a mixed private/public answer before opening a second connection", async () => {
    net.dns
      .mockResolvedValueOnce([{ address: "1.1.1.1", family: 4 }])
      .mockResolvedValueOnce([
        { address: "8.8.8.8", family: 4 },
        { address: "10.0.0.1", family: 4 },
      ]);
    feed(response(302, { location: "https://redirect.example.com/a" }, []));
    await expect(
      media.acquire("https://audio.example.com/start"),
    ).rejects.toThrow(/restricted/);
    expect(net.dns).toHaveBeenCalledTimes(2);
    expect(net.get).toHaveBeenCalledTimes(1);
  });
  it("follows safe redirects with a hop limit", async () => {
    feed(
      ...Array.from({ length: 4 }, () =>
        response(302, { location: "/next" }, []),
      ),
    );
    await expect(
      media.acquire("https://audio.example.com/start"),
    ).rejects.toThrow(/redirects/);
    expect(net.get).toHaveBeenCalledTimes(4);
  });
  it("rejects misleading sizes, chunk overflow, truncated payloads and unsupported containers, cleaning scratch files", async () => {
    const wave = Buffer.from("RIFFxxxxWAVExxxxxxxxxx");
    const cases = [
      response(500, {}, []),
      response(200, { "content-encoding": "gzip" }, []),
      response(200, { "content-length": "1024" }, []),
      response(200, {}, [wave, Buffer.alloc(400)]),
      response(200, {}, [Buffer.from("not an audio file!")]),
      response(200, {}, [wave], false),
    ];
    for (const res of cases) {
      feed(res);
      await expect(
        media.acquire("https://audio.example.com/item"),
      ).rejects.toThrow();
      expect(await readdir(dir)).toEqual([]);
    }
  });
  it("rejects a fourth active download without creating a socket", async () => {
    let release: ((v: unknown) => void) | undefined;
    const gate = new Promise((r) => {
      release = r;
    });
    net.dns.mockImplementation(() => gate);
    const three = Array.from({ length: 3 }, () =>
      media.acquire("https://audio.example.com/item"),
    );
    await expect(
      media.acquire("https://audio.example.com/item"),
    ).rejects.toThrow(/busy/);
    release!([]);
    expect(
      (await Promise.allSettled(three)).every((x) => x.status === "rejected"),
    ).toBe(true);
    expect(net.get).not.toHaveBeenCalled();
  });
});
