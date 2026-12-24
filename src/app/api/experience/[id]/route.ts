import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminSession } from "@/lib/auth";
import { updateExperience, deleteExperience, type Experience } from "@/lib/db";

const text = (max: number) => z.string().max(max);
const singleLine = (max: number) =>
  z
    .string()
    .max(max)
    .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), "Must be a single line");

// Nullable text fields: an explicit null or an empty string clears the column; omitting the
// field leaves it unchanged.
const nullableText = (max: number) =>
  z
    .union([text(max), z.null()])
    .transform((v) => (v === null || v === "" ? null : v));

const nullableSingleLine = (max: number) =>
  z
    .union([singleLine(max), z.null()])
    .transform((v) => (v === null || v === "" ? null : v));

// ExperienceForm submits `current` as 1/0; API callers may send a boolean. Anything else is
// rejected rather than coerced by truthiness.
const currentFlag = z
  .union([z.boolean(), z.literal(0), z.literal(1)])
  .transform((v) => (v ? 1 : 0));

const patchSchema = z
  .object({
    company: singleLine(200).optional(),
    role: singleLine(200).optional(),
    description: nullableText(5000).optional(),
    startDate: nullableSingleLine(50).optional(),
    endDate: nullableSingleLine(50).optional(),
    current: currentFlag.optional(),
    sortOrder: z.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!(await getAdminSession())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = patchSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Invalid request body",
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
      },
      { status: 400 },
    );
  }
  const data: Partial<Omit<Experience, "id" | "createdAt" | "updatedAt">> = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value !== undefined) (data as Record<string, unknown>)[key] = value;
  }
  if (Object.keys(data).length === 0) {
    return NextResponse.json({ error: "No updatable fields provided" }, { status: 400 });
  }
  const experience = await updateExperience(id, data);
  return NextResponse.json(experience);
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!(await getAdminSession())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  await deleteExperience(id);
  return NextResponse.json({ ok: true });
}
