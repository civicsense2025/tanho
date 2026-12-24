import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth";
import { writeFile, mkdir } from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { put } from "@vercel/blob";

const UPLOADS_DIR = path.join(process.cwd(), "public", "uploads");

/** Media extensions the admin editors upload. Active document types (.html, .svg, .js, ...) are
 * deliberately excluded so an uploaded file can never be served as a script-bearing document
 * from the site's own origin. */
const ALLOWED_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "mp4", "webm", "mov", "m4v"]);
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** Matches src/lib/content/store.ts: Vercel's serverless filesystem is
 * read-only outside /tmp in production, so uploads go to Vercel Blob there
 * instead of the local public/uploads/ directory. */
function isWritableFsEnvironment(): boolean {
  return process.env.CONTENT_PROVIDER === "fs" || process.env.NODE_ENV !== "production";
}

export async function POST(req: NextRequest) {
  if (!(await getAdminSession())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const form = await req.formData().catch(() => null);
  if (!form) return NextResponse.json({ error: "Invalid form data" }, { status: 400 });
  const file = form.get("file");
  if (!file || typeof file === "string") return NextResponse.json({ error: "No file" }, { status: 400 });
  const parts = file.name.split(".");
  const ext = parts.length > 1 ? parts.pop()!.toLowerCase() : "";
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return NextResponse.json({ error: "Unsupported file type" }, { status: 400 });
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json({ error: "File is too large" }, { status: 400 });
  }
  const name = `${randomUUID()}.${ext}`;

  if (isWritableFsEnvironment()) {
    await mkdir(UPLOADS_DIR, { recursive: true });
    await writeFile(path.join(UPLOADS_DIR, name), new Uint8Array(await file.arrayBuffer()));
    return NextResponse.json({ url: `/uploads/${name}` });
  }

  const blob = await put(name, file, { access: "public", addRandomSuffix: false });
  return NextResponse.json({ url: blob.url });
}
