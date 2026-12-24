import { cookies } from "next/headers";
import type { ContentEntry, ContentType } from "@/lib/db";
import { verifyPostAccess, ACCESS_COOKIE_NAME } from "@/lib/stripe/entitlement";

/**
 * Fields of a paid post that are safe to expose to unentitled readers as a teaser. Everything
 * else in `data` -- the body and any custom richtext/block-list fields an admin may have added
 * to the post type -- is withheld.
 */
export const PAID_POST_TEASER_FIELDS = ["subtitle", "excerpt", "coverImage", "visibility"] as const;
const PAID_POST_TEASER_FIELD_SET = new Set<string>(PAID_POST_TEASER_FIELDS);

/**
 * Redacts a paid post to its public teaser fields before it leaves the generic content-entries
 * API or the generic /[typeSlug]/[slug] page, mirroring the gating already done correctly in
 * src/app/posts/[slug]/page.tsx. The generic API has no per-content-type entitlement model
 * (that's real future work -- see the plan's own note on this), so this is scoped narrowly:
 * only entries of the "post" content type with data.visibility === "paid" are checked, so a
 * custom type that happens to have an unrelated "visibility" field is never falsely redacted.
 */
export async function redactPaidEntry(entry: ContentEntry, type: ContentType | undefined): Promise<ContentEntry> {
  if (type?.slug !== "post") return entry;

  let data: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(entry.data);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return entry;
    data = parsed as Record<string, unknown>;
  } catch {
    return entry;
  }
  if (data.visibility !== "paid") return entry;

  const token = (await cookies()).get(ACCESS_COOKIE_NAME)?.value;
  if (await verifyPostAccess(token)) return entry;

  const teaser: Record<string, unknown> = {};
  for (const key of Object.keys(data)) {
    if (PAID_POST_TEASER_FIELD_SET.has(key)) teaser[key] = data[key];
  }
  return { ...entry, data: JSON.stringify(teaser) };
}
