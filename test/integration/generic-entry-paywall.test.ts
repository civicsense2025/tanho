import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// Regression test for a paywall bypass on the generic /[typeSlug]/[slug] route: a paid post
// is reachable at /post/<slug> as well as /posts/<slug>, and the generic route rendered the
// entry's richtext fields (including the paid body) without any entitlement check.

const getContentEntry = vi.fn();
const getContentTypeBySlug = vi.fn();
const getAdminSession = vi.fn();
const getSettings = vi.fn();
const verifyPostAccess = vi.fn();
const cookieGet = vi.fn();

vi.mock("@/lib/db", () => ({
  getContentEntry: (t: string, s: string) => getContentEntry(t, s),
  getContentTypeBySlug: (s: string) => getContentTypeBySlug(s),
}));
vi.mock("@/lib/auth", () => ({ getAdminSession: () => getAdminSession() }));
vi.mock("@/lib/settings", () => ({ getSettings: () => getSettings() }));
vi.mock("@/lib/stripe/entitlement", () => ({
  verifyPostAccess: (t: string | undefined) => verifyPostAccess(t),
  ACCESS_COOKIE_NAME: "post_access",
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: cookieGet }) }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

const POST_TYPE = {
  id: "type-post",
  slug: "post",
  name: "Post",
  icon: null,
  fields: JSON.stringify([
    { key: "subtitle", label: "Subtitle", kind: "text" },
    { key: "excerpt", label: "Excerpt", kind: "textarea" },
    { key: "coverImage", label: "Cover Image", kind: "image" },
    { key: "visibility", label: "Visibility", kind: "select", options: ["public", "paid"] },
    { key: "body", label: "Body", kind: "richtext" },
  ]),
  isBuiltIn: 1,
  sortOrder: 2,
  seoTitleTemplate: null,
  seoDescriptionTemplate: null,
  createdAt: "",
  updatedAt: "",
};

function postEntry(visibility: string) {
  return {
    id: "entry-1",
    contentTypeId: "type-post",
    slug: "paid-post",
    title: "A Paid Post",
    status: "published",
    scheduledAt: null,
    publishedAt: "2026-01-01T00:00:00.000Z",
    sortOrder: 0,
    seoTitle: null,
    seoDescription: null,
    ogImage: null,
    canonicalUrl: null,
    noIndex: 0,
    data: JSON.stringify({ visibility, excerpt: "teaser", body: "<p>the full paid body</p>" }),
    createdAt: "",
    updatedAt: "",
  };
}

async function renderGenericPost() {
  const { default: GenericEntryPage } = await import("@/app/[typeSlug]/[slug]/page");
  const element = await GenericEntryPage({ params: Promise.resolve({ typeSlug: "post", slug: "paid-post" }) });
  return renderToStaticMarkup(element);
}

beforeEach(() => {
  getContentEntry.mockReset().mockResolvedValue(postEntry("paid"));
  getContentTypeBySlug.mockReset().mockResolvedValue(POST_TYPE);
  getAdminSession.mockReset().mockResolvedValue(false);
  getSettings.mockReset().mockResolvedValue({ features: { newsletter: true }, author: "Author" });
  verifyPostAccess.mockReset().mockResolvedValue(false);
  cookieGet.mockReset().mockReturnValue(undefined);
});

describe("generic /[typeSlug]/[slug] route -- paid post gating", () => {
  it("does not render a paid post's body for an unauthenticated, non-entitled reader", async () => {
    const html = await renderGenericPost();
    expect(html).toContain("A Paid Post");
    expect(html).not.toContain("the full paid body");
  });

  it("renders the body when the reader has a valid, still-active entitlement", async () => {
    verifyPostAccess.mockResolvedValue(true);
    cookieGet.mockReturnValue({ value: "valid-token" });
    const html = await renderGenericPost();
    expect(html).toContain("the full paid body");
  });

  it("renders the body for an admin previewing the entry", async () => {
    getAdminSession.mockResolvedValue(true);
    const html = await renderGenericPost();
    expect(html).toContain("the full paid body");
  });

  it("renders a public post's body without entitlement", async () => {
    getContentEntry.mockResolvedValue(postEntry("public"));
    const html = await renderGenericPost();
    expect(html).toContain("the full paid body");
  });
});
