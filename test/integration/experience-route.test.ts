import { describe, it, expect, vi, beforeEach } from "vitest";

// PATCH /api/experience/[id] used to always write `current: body.current ? 1 : 0`, so a
// partial update that omitted `current` silently cleared the "currently work here" flag,
// and it spread the raw body into the update payload.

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

beforeEach(() => {
  getAdminSession.mockReset().mockResolvedValue(true);
  updateExperience.mockReset().mockResolvedValue({ id: "exp-1" });
});

describe("PATCH /api/experience/[id]", () => {
  it("does not reset current when the field is omitted", async () => {
    const { PATCH } = await import("@/app/api/experience/[id]/route");
    await PATCH(patchReq({ description: "Updated" }) as never, { params: Promise.resolve({ id: "exp-1" }) });
    expect(updateExperience).toHaveBeenCalledWith("exp-1", { description: "Updated" });
  });

  it("maps current to 1/0 when provided", async () => {
    const { PATCH } = await import("@/app/api/experience/[id]/route");
    await PATCH(patchReq({ current: true }) as never, { params: Promise.resolve({ id: "exp-1" }) });
    expect(updateExperience).toHaveBeenCalledWith("exp-1", { current: 1 });
    await PATCH(patchReq({ current: false }) as never, { params: Promise.resolve({ id: "exp-1" }) });
    expect(updateExperience).toHaveBeenLastCalledWith("exp-1", { current: 0 });
  });

  it("ignores unknown fields", async () => {
    const { PATCH } = await import("@/app/api/experience/[id]/route");
    await PATCH(patchReq({ role: "Engineer", createdAt: "1999-01-01" }) as never, { params: Promise.resolve({ id: "exp-1" }) });
    expect(updateExperience).toHaveBeenCalledWith("exp-1", { role: "Engineer" });
  });
});
