import { describe, it, expect, vi, beforeEach } from "vitest";

// PATCH /api/experience/[id] used to always write `current: body.current ? 1 : 0`, so a
// partial update that omitted `current` silently cleared the "currently work here" flag,
// and it spread the raw body into the update payload. It now validates the body strictly
// before touching the database.

const getAdminSession = vi.fn();
const updateExperience = vi.fn();
const createExperience = vi.fn();
const deleteExperience = vi.fn();
const listExperience = vi.fn();

vi.mock("@/lib/auth", () => ({ getAdminSession: () => getAdminSession() }));
vi.mock("@/lib/db", () => ({
  listExperience: () => listExperience(),
  createExperience: (d: unknown) => createExperience(d),
  updateExperience: (id: string, d: unknown) => updateExperience(id, d),
  deleteExperience: (id: string) => deleteExperience(id),
}));

function patchReq(body: unknown) {
  return new Request("http://localhost/api/experience/exp-1", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function rawPatchReq(body: string) {
  return new Request("http://localhost/api/experience/exp-1", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

async function callPatch(req: Request) {
  const { PATCH } = await import("@/app/api/experience/[id]/route");
  return PATCH(req as never, { params: Promise.resolve({ id: "exp-1" }) });
}

beforeEach(() => {
  getAdminSession.mockReset().mockResolvedValue(true);
  updateExperience.mockReset().mockResolvedValue({ id: "exp-1" });
});

describe("PATCH /api/experience/[id]", () => {
  it("does not reset current when the field is omitted", async () => {
    const res = await callPatch(patchReq({ description: "Updated" }));
    expect(res.status).toBe(200);
    expect(updateExperience).toHaveBeenCalledWith("exp-1", { description: "Updated" });
  });

  it("maps current to 1/0 when provided as boolean or 1/0", async () => {
    await callPatch(patchReq({ current: true }));
    expect(updateExperience).toHaveBeenCalledWith("exp-1", { current: 1 });
    await callPatch(patchReq({ current: false }));
    expect(updateExperience).toHaveBeenLastCalledWith("exp-1", { current: 0 });
    await callPatch(patchReq({ current: 1 }));
    expect(updateExperience).toHaveBeenLastCalledWith("exp-1", { current: 1 });
    await callPatch(patchReq({ current: 0 }));
    expect(updateExperience).toHaveBeenLastCalledWith("exp-1", { current: 0 });
  });

  it("accepts the full payload ExperienceForm sends", async () => {
    const res = await callPatch(
      patchReq({
        company: "Acme",
        role: "Engineer",
        description: "Built things",
        startDate: "2018",
        endDate: "",
        current: 1,
        sortOrder: 2,
      }),
    );
    expect(res.status).toBe(200);
    expect(updateExperience).toHaveBeenCalledWith("exp-1", {
      company: "Acme",
      role: "Engineer",
      description: "Built things",
      startDate: "2018",
      endDate: null,
      current: 1,
      sortOrder: 2,
    });
  });

  it("clears nullable fields on explicit null and empty string", async () => {
    const res = await callPatch(
      patchReq({ description: null, startDate: "", endDate: null, current: false }),
    );
    expect(res.status).toBe(200);
    expect(updateExperience).toHaveBeenCalledWith("exp-1", {
      description: null,
      startDate: null,
      endDate: null,
      current: 0,
    });
  });

  it("rejects malformed JSON without touching the database", async () => {
    const res = await callPatch(rawPatchReq("{not json"));
    expect(res.status).toBe(400);
    expect(updateExperience).not.toHaveBeenCalled();
  });

  it("rejects arrays, null, and primitive bodies without touching the database", async () => {
    for (const body of [[], null, "text", 42, true]) {
      const res = await callPatch(patchReq(body));
      expect(res.status).toBe(400);
    }
    expect(updateExperience).not.toHaveBeenCalled();
  });

  it("rejects wrong field types without touching the database", async () => {
    const badBodies = [
      { company: 123 },
      { company: null },
      { role: ["Engineer"] },
      { description: 42 },
      { startDate: {} },
      { endDate: [] },
      { current: "true" },
      { current: 2 },
      { current: null },
      { sortOrder: -1 },
      { sortOrder: 1.5 },
      { sortOrder: "3" },
      { startDate: "2018\n2020" },
    ];
    for (const body of badBodies) {
      const res = await callPatch(patchReq(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(updateExperience).not.toHaveBeenCalled();
  });

  it("rejects unknown fields without touching the database", async () => {
    const res = await callPatch(patchReq({ role: "Engineer", createdAt: "1999-01-01" }));
    expect(res.status).toBe(400);
    expect(updateExperience).not.toHaveBeenCalled();
  });

  it("rejects an empty patch without touching the database", async () => {
    const res = await callPatch(patchReq({}));
    expect(res.status).toBe(400);
    expect(updateExperience).not.toHaveBeenCalled();
  });

  it("returns 401 when not authenticated", async () => {
    getAdminSession.mockResolvedValue(false);
    const res = await callPatch(patchReq({ role: "Engineer" }));
    expect(res.status).toBe(401);
    expect(updateExperience).not.toHaveBeenCalled();
  });
});
