import { describe, it, expect, vi, beforeEach } from "vitest";

// The upload endpoint used to accept any file extension and had no size limit, so an uploaded
// file could be stored and served as an active document from the site's own origin.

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

function uploadReq(file: File) {
  const fd = new FormData();
  fd.append("file", file);
  return new Request("http://localhost/api/upload", { method: "POST", body: fd });
}

beforeEach(() => {
  getAdminSession.mockReset().mockResolvedValue(true);
  writeFile.mockReset().mockResolvedValue(undefined);
  mkdir.mockReset().mockResolvedValue(undefined);
  put.mockReset().mockResolvedValue({ url: "https://blob.example/x" });
  process.env.CONTENT_PROVIDER = "fs";
});

describe("POST /api/upload", () => {
  it("401s an unauthenticated caller", async () => {
    getAdminSession.mockResolvedValue(false);
    const { POST } = await import("@/app/api/upload/route");
    const res = await POST(uploadReq(new File(["x"], "photo.png", { type: "image/png" })) as never);
    expect(res.status).toBe(401);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("stores an allowed image with a generated name", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const res = await POST(uploadReq(new File(["png-bytes"], "Photo.PNG", { type: "image/png" })) as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).toMatch(/^\/uploads\/[0-9a-f-]+\.png$/);
    expect(writeFile).toHaveBeenCalledOnce();
  });

  it("rejects an active document extension such as .html", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const res = await POST(uploadReq(new File(["<script>alert(1)</script>"], "page.html", { type: "text/html" })) as never);
    expect(res.status).toBe(400);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("rejects .svg uploads", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const res = await POST(uploadReq(new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" })) as never);
    expect(res.status).toBe(400);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("rejects a file with no extension", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const res = await POST(uploadReq(new File(["x"], "png", { type: "image/png" })) as never);
    expect(res.status).toBe(400);
  });

  it("rejects a file over the size limit", async () => {
    const { POST } = await import("@/app/api/upload/route");
    const big = new File([new Uint8Array(26 * 1024 * 1024)], "big.png", { type: "image/png" });
    const res = await POST(uploadReq(big) as never);
    expect(res.status).toBe(400);
    expect(writeFile).not.toHaveBeenCalled();
  });
});
