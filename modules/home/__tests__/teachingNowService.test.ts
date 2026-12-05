import { beforeEach, describe, expect, it, vi } from "vitest";

const db = {
  sharedIntegrationSchool: { findFirst: vi.fn() },
  user: { findMany: vi.fn() },
  observation: { groupBy: vi.fn() },
};
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/integrationSecrets", () => ({ decryptCredentials: () => ({ schoolHostname: "x", username: "u", password: "p" }) }));
const listArborLessonsOnDate = vi.fn();
vi.mock("@/lib/integrations/arbor/lessonSchedule", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/integrations/arbor/lessonSchedule")>()),
  listArborLessonsOnDate: (...args: unknown[]) => listArborLessonsOnDate(...args),
}));

const { getTeachingNow } = await import("../teachingNow");

const at = (hhmm: string) => new Date(`2026-12-07T${hhmm}:00Z`); // December: London = UTC

beforeEach(() => {
  vi.clearAllMocks();
  db.sharedIntegrationSchool.findFirst.mockResolvedValue({ integration: { id: "int1", credentialsCiphertext: "c" } });
  listArborLessonsOnDate.mockResolvedValue({
    plan: { root: "Session" },
    lessons: [
      { id: "1", start: "2026-12-07T09:00", end: "2026-12-07T10:00", className: "10X/Ma1", subject: "Mathematics", room: "M4", staff: [{ id: "s1", fullName: "Ada" }] },
      { id: "2", start: "2026-12-07T09:00", end: "2026-12-07T10:00", className: "8Y/En2", subject: "English", room: null, staff: [{ id: "s2", fullName: "Bea" }] },
      { id: "3", start: "2026-12-07T09:00", end: "2026-12-07T10:00", className: "Y5 Robins", subject: "Primary", room: null, staff: [{ id: "s9", fullName: "Other school" }] },
      { id: "5", start: "2026-12-07T10:00", end: "2026-12-07T11:00", className: "Y5 Robins", subject: "Primary", room: null, staff: [{ id: "s9", fullName: "Other school" }] },
      { id: "4", start: "2026-12-07T10:20", end: "2026-12-07T11:20", className: "11Z/Sc1", subject: "Science", room: "S2", staff: [{ id: "s2", fullName: "Bea" }] },
    ],
  });
  db.user.findMany.mockResolvedValue([{ id: "u1", fullName: "Ada Lovelace", externalId: "s1" }, { id: "u2", fullName: "Bea Brown", externalId: "s2" }]);
  db.observation.groupBy.mockResolvedValue([{ observedTeacherId: "u1", _max: { observedAt: new Date("2026-11-27T10:00:00Z") } }]);
});

describe("getTeachingNow", () => {
  it("returns not-connected when the school has no Arbor link", async () => {
    db.sharedIntegrationSchool.findFirst.mockResolvedValue(null);
    expect(await getTeachingNow("t1", at("09:30"))).toEqual({ status: "not-connected" });
  });

  it("lists this school's teachers now, never-observed first, and the next period", async () => {
    const result = await getTeachingNow("t1", at("09:30"), { force: true });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.now.map((r) => [r.teacherName, r.room, r.daysSinceObserved])).toEqual([["Bea Brown", null, null], ["Ada Lovelace", "M4", 9]]);
    expect(result.nextStart).toBe("10:20");
    expect(result.next.map((r) => r.className)).toEqual(["11Z/Sc1"]);
    expect(db.user.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ tenantId: "t1", dataSource: "ARBOR" }) }));
  });

  it("reports Arbor failures without throwing", async () => {
    listArborLessonsOnDate.mockRejectedValue(new Error("You do not have access to `Session.location`."));
    expect(await getTeachingNow("t1", at("09:30"), { force: true })).toEqual({ status: "unavailable", message: "You do not have access to `Session.location`." });
  });
});
