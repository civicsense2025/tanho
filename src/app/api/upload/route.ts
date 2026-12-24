import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth";
import { writeFile, mkdir } from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { put } from "@vercel/blob";

const UPLOADS_DIR = path.join(process.cwd(), "public", "uploads");

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
/** Headroom for multipart boundaries and part headers on top of the file itself. */
const MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const MAX_REQUEST_BYTES = MAX_UPLOAD_BYTES + MAX_MULTIPART_OVERHEAD_BYTES;

interface MediaKind {
  /** Client extensions accepted for this media kind (lowercase, without dot). */
  extensions: string[];
  /** Server-chosen extension and content type used for storage and serving. */
  canonicalExtension: string;
  contentType: string;
  matches: (bytes: Uint8Array) => boolean;
}

function ascii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function bytesEqual(bytes: Uint8Array, offset: number, expected: number[]): boolean {
  if (bytes.length < offset + expected.length) return false;
  return expected.every((b, i) => bytes[offset + i] === b);
}

function ftypBrand(bytes: Uint8Array): string | null {
  if (!ascii(bytes, 4, "ftyp") || bytes.length < 12) return null;
  return String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Media the admin editors upload, identified by magic bytes. Active document types (.html,
 * .svg, .js, ...) are deliberately absent so an uploaded file can never be served as a
 * script-bearing document from the site's own origin. */
const MEDIA_KINDS: MediaKind[] = [
  { extensions: ["png"], canonicalExtension: "png", contentType: "image/png", matches: (b) => bytesEqual(b, 0, PNG_SIGNATURE) },
  { extensions: ["jpg", "jpeg"], canonicalExtension: "jpg", contentType: "image/jpeg", matches: (b) => bytesEqual(b, 0, [0xff, 0xd8, 0xff]) },
  { extensions: ["gif"], canonicalExtension: "gif", contentType: "image/gif", matches: (b) => ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a") },
  { extensions: ["webp"], canonicalExtension: "webp", contentType: "image/webp", matches: (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP") },
  {
    extensions: ["avif"],
    canonicalExtension: "avif",
    contentType: "image/avif",
    matches: (b) => {
      const brand = ftypBrand(b);
      return brand === "avif" || brand === "avis";
    },
  },
  {
    extensions: ["mov"],
    canonicalExtension: "mov",
    contentType: "video/quicktime",
    matches: (b) =>
      ftypBrand(b) === "qt  " || ascii(b, 4, "moov") || ascii(b, 4, "mdat") || ascii(b, 4, "wide") || ascii(b, 4, "free"),
  },
  { extensions: ["mp4", "m4v"], canonicalExtension: "mp4", contentType: "video/mp4", matches: (b) => ftypBrand(b) !== null },
  { extensions: ["webm"], canonicalExtension: "webm", contentType: "video/webm", matches: (b) => bytesEqual(b, 0, [0x1a, 0x45, 0xdf, 0xa3]) },
];

const ALLOWED_EXTENSIONS = new Set(MEDIA_KINDS.flatMap((m) => m.extensions));

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot > 0 && dot < filename.length - 1 ? filename.slice(dot + 1).toLowerCase() : "";
}

/** Matches src/lib/content/store.ts: Vercel's serverless filesystem is
 * read-only outside /tmp in production, so uploads go to Vercel Blob there
 * instead of the local public/uploads/ directory. */
function isWritableFsEnvironment(): boolean {
  return process.env.CONTENT_PROVIDER === "fs" || process.env.NODE_ENV !== "production";
}

/** Reads the request body with a hard byte budget, aborting before buffering past the cap. */
async function readBoundedBody(req: NextRequest, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (!Number.isFinite(length) || length > maxBytes) return null;
  }
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) return null;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function POST(req: NextRequest) {
  if (!(await getAdminSession())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    return NextResponse.json({ error: "Expected multipart form data" }, { status: 400 });
  }
  const raw = await readBoundedBody(req, MAX_REQUEST_BYTES);
  if (raw === null) return NextResponse.json({ error: "File is too large" }, { status: 413 });
  const form = await new Request("http://localhost/api/upload", {
    method: "POST",
    headers: { "content-type": contentType },
    body: raw,
  })
    .formData()
    .catch(() => null);
  if (!form) return NextResponse.json({ error: "Invalid form data" }, { status: 400 });
  const file = form.get("file");
  if (!file || typeof file === "string") return NextResponse.json({ error: "No file" }, { status: 400 });
  if (file.size > MAX_UPLOAD_BYTES) return NextResponse.json({ error: "File is too large" }, { status: 413 });

  const ext = extensionOf(file.name);
  if (!ALLOWED_EXTENSIONS.has(ext)) return NextResponse.json({ error: "Unsupported file type" }, { status: 400 });

  const bytes = new Uint8Array(await file.arrayBuffer());
  const media = MEDIA_KINDS.find((kind) => kind.matches(bytes));
  if (!media) return NextResponse.json({ error: "Unsupported or invalid media file" }, { status: 400 });
  if (!media.extensions.includes(ext)) {
    return NextResponse.json({ error: "File contents do not match its extension" }, { status: 400 });
  }
  const name = `${randomUUID()}.${media.canonicalExtension}`;

  if (isWritableFsEnvironment()) {
    await mkdir(UPLOADS_DIR, { recursive: true });
    await writeFile(path.join(UPLOADS_DIR, name), bytes);
    return NextResponse.json({ url: `/uploads/${name}` });
  }

  const blob = await put(name, Buffer.from(bytes), { access: "public", addRandomSuffix: false, contentType: media.contentType });
  return NextResponse.json({ url: blob.url });
}
