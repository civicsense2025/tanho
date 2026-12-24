import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth";
import { updateExperience, deleteExperience, type Experience } from "@/lib/db";

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!(await getAdminSession())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  // Whitelist editable columns so only known fields reach the UPDATE clause, and only touch
  // `current` when the caller actually sent it.
  const data: Partial<Omit<Experience, "id" | "createdAt" | "updatedAt">> = {};
  if (typeof body.company === "string") data.company = body.company;
  if (typeof body.role === "string") data.role = body.role;
  if ("description" in body) data.description = (body.description as string) || null;
  if ("startDate" in body) data.startDate = (body.startDate as string) || null;
  if ("endDate" in body) data.endDate = (body.endDate as string) || null;
  if ("current" in body) data.current = body.current ? 1 : 0;
  if (typeof body.sortOrder === "number") data.sortOrder = body.sortOrder;
  const experience = await updateExperience(id, data);
  return NextResponse.json(experience);
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!(await getAdminSession())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  await deleteExperience(id);
  return NextResponse.json({ ok: true });
}
