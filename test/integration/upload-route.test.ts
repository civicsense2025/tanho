import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The upload endpoint used to accept any file extension and had no size limit, so an uploaded
// file could be stored and served as an active document from the site's own origin. It now
// enforces a streamed request-body budget before buffering, validates media by magic bytes,
// and stores files under a server-chosen canonical extension/content type.

const getAdminSession = vi.fn();
const writeFile = vi.fn();
const mkdir = vi.fn();
const put = vi.fn();

vi.mock("@/lib/auth", () => ({ getAdminSession: () => getAdminSession() }));
vi.mock("fs/promises", () => ({
  writeFile: (...args: unknown[]) => writeFile(...args),
  mkdir: (...args: unknown[]) => mkdir(...args),
}));
vi.mock("@vercel/blob", () => ({ put: (...args: unknown[]) => put(...args) }));

const enc = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>;
const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
};

const PNG = concat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), new Uint8Array([0, 0, 0, 0]));
const JPEG = concat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), new Uint8Array([0, 0, 0, 0]));
const GIF = enc("GIF89a....");
const WEBP = concat(enc("RIFF"), new Uint8Array([0, 0, 0, 0]), enc("WEBP"));
const AVIF = concat(new Uint8Array([0, 0, 0, 0x1c]), enc("ftypavif"), new Uint8Array([0, 0, 0, 0]));
const MP4 = concat(new Uint8Array([0, 0, 0, 0x18]), enc("ftypisom"), new Uint8Array([0, 0, 0, 0]));
const MOV = concat(new Uint8Array([0, 0, 0, 0x14]), enc("ftypqt  "), new Uint8Array([0, 0, 0, 0]));
const WEBM = concat(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), new Uint8Array([0, 0, 0, 0]));
const HTML = enc("<script>alert(1)</script>");

function uploadReq(file: File) {
  const fd = new FormData();
  fd.append("file", file);
  return new Request("http://localhost/api/upload", { method: "POST", body: fd });
}

beforeEach(() => {
  getAdminSession.mockReset().mockResolvedValue(true);
  writeFile.mockReset().mockResolvedValue(undefined);
  mkdir.mockReset().mockResolvedValue(undefined);
  put.mockReset().mockResolvedValue({ url: "https://blob.example/upload" });
  process.env.CONTENT_PROVIDER = "fs";
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/upload", () => {
  it("401s an unauthenticated caller", async () => {
    getAdminSession.mockResolvedValue(false);
    const { POST } = await import("@/app/api/upload/route");
    const res = await POST(uploadReq(new File([PNG], "photo.png", { type: "image/png" })) as never);
    expect(res.status).toBe(401);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("stores a valid image with a canonical generated name and the validated bytes", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const res = await POST(uploadReq(new File([PNG], "Photo.PNG", { type: "image/png" })) as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).toMatch(/^\/uploads\/[0-9a-f-]+\.png$/);
    expect(writeFile).toHaveBeenCalledOnce();
    const [writtenPath, writtenBytes] = writeFile.mock.calls[0];
    expect(String(writtenPath)).toMatch(/\/uploads\/[0-9a-f-]+\.png$/);
    expect(Array.from(writtenBytes as Uint8Array)).toEqual(Array.from(PNG));
  });

  it("canonicalizes accepted aliases (.jpeg to .jpg, .m4v to .mp4)", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const jpegRes = await POST(uploadReq(new File([JPEG], "photo.jpeg", { type: "image/jpeg" })) as never);
    expect((await jpegRes.json()).url).toMatch(/\.jpg$/);
    const m4vRes = await POST(uploadReq(new File([MP4], "clip.m4v", { type: "video/x-m4v" })) as never);
    expect((await m4vRes.json()).url).toMatch(/\.mp4$/);
  });

  it("accepts each supported media kind by magic bytes", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const cases: Array<[string, Uint8Array<ArrayBuffer>, string]> = [
      ["a.png", PNG, "png"],
      ["a.jpg", JPEG, "jpg"],
      ["a.gif", GIF, "gif"],
      ["a.webp", WEBP, "webp"],
      ["a.avif", AVIF, "avif"],
      ["a.mp4", MP4, "mp4"],
      ["a.mov", MOV, "mov"],
      ["a.webm", WEBM, "webm"],
    ];
    for (const [name, bytes, canonical] of cases) {
      const res = await POST(uploadReq(new File([bytes], name, { type: "application/octet-stream" })) as never);
      expect(res.status, name).toBe(200);
      expect((await res.json()).url, name).toMatch(new RegExp(`\\.${canonical}$`));
    }
  });

  it("rejects active document extensions such as .html and .svg", async () => {
    const { POST } = await import("@/app/api/upload/route");
    for (const [name, bytes] of [["page.html", HTML], ["logo.svg", enc("<svg/>")]] as Array<[string, Uint8Array<ArrayBuffer>]>) {
      const res = await POST(uploadReq(new File([bytes], name, { type: "text/html" })) as never);
      expect(res.status, name).toBe(400);
    }
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("rejects a file with no extension", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const res = await POST(uploadReq(new File([PNG], "png", { type: "image/png" })) as never);
    expect(res.status).toBe(400);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("rejects malformed content that does not match any allowed media signature", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const res = await POST(uploadReq(new File([HTML], "photo.png", { type: "image/png" })) as never);
    expect(res.status).toBe(400);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("rejects content whose detected media does not match the filename extension", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const res = await POST(uploadReq(new File([JPEG], "photo.png", { type: "image/png" })) as never);
    expect(res.status).toBe(400);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("rejects a non-multipart request", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const req = new Request("http://localhost/api/upload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const res = await POST(req as never);
    expect(res.status).toBe(400);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("rejects an oversized streamed body before parsing and writes nothing", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const big = new File([new Uint8Array(26 * 1024 * 1024)], "big.png", { type: "image/png" });
    const res = await POST(uploadReq(big) as never);
    expect(res.status).toBe(413);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("rejects an oversized declared Content-Length without reading the body", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const req = new Request("http://localhost/api/upload", {
      method: "POST",
      headers: {
        "content-type": "multipart/form-data; boundary=----x",
        "content-length": String(30 * 1024 * 1024),
      },
      body: "small",
    });
    const res = await POST(req as never);
    expect(res.status).toBe(413);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("uses the Blob adapter with the server-chosen content type in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    delete process.env.CONTENT_PROVIDER;
    const { POST } = await import("@/app/api/upload/route");
    const res = await POST(uploadReq(new File([PNG], "photo.png", { type: "image/png" })) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).url).toBe("https://blob.example/upload");
    expect(writeFile).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledOnce();
    const [name, bytes, options] = put.mock.calls[0];
    expect(String(name)).toMatch(/^[0-9a-f-]+\.png$/);
    expect(Array.from(bytes as Uint8Array)).toEqual(Array.from(PNG));
    expect(options).toEqual({ access: "public", addRandomSuffix: false, contentType: "image/png" });
  });

  it("does not write to Blob storage when validation fails", async () => {
    vi.stubEnv("NODE_ENV", "production");
    delete process.env.CONTENT_PROVIDER;
    const { POST } = await import("@/app/api/upload/route");
    const res = await POST(uploadReq(new File([HTML], "photo.png", { type: "image/png" })) as never);
    expect(res.status).toBe(400);
    expect(put).not.toHaveBeenCalled();
  });
});
