import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
import { rankForObservation, splitNowAndNext } from "../teachingNow";
import { matchDepartment } from "@/app/(tenant)/observe/components/observationDraft";

const lesson = (id: string, start: string, end: string) => ({ id, start: `2026-12-07T${start}`, end: `2026-12-07T${end}`, className: id, subject: "", room: null, staff: [] });

describe("splitNowAndNext", () => {
  const lessons = [lesson("p1", "09:00", "10:00"), lesson("p2a", "10:00", "11:00"), lesson("p2b", "10:00", "11:00"), lesson("p3", "11:20", "12:20")];
  it("treats a lesson as running from its start up to (not including) its end", () => {
    const { now, next, nextStart } = splitNowAndNext(lessons, "2026-12-07T10:00");
    expect(now.map((l) => l.id)).toEqual(["p2a", "p2b"]);
    expect(nextStart).toBe("2026-12-07T11:20");
    expect(next.map((l) => l.id)).toEqual(["p3"]);
  });
  it("shows the next lessons during break", () => {
    const { now, next } = splitNowAndNext(lessons, "2026-12-07T11:05");
    expect(now).toEqual([]);
    expect(next.map((l) => l.id)).toEqual(["p3"]);
  });
});

describe("rankForObservation", () => {
  it("puts never-observed first, then longest gap", () => {
    const ranked = rankForObservation([
      { teacherName: "B", daysSinceObserved: 3 },
      { teacherName: "C", daysSinceObserved: null },
      { teacherName: "A", daysSinceObserved: 40 },
      { teacherName: "D", daysSinceObserved: 3 },
    ]);
    expect(ranked.map((r) => r.teacherName)).toEqual(["C", "A", "B", "D"]);
  });
});

describe("matchDepartment", () => {
  const depts = [{ id: "1", name: "Maths" }, { id: "2", name: "English" }, { id: "3", name: "Science" }, { id: "4", name: "Computer Science" }];
  it("matches Arbor subject names to departments", () => {
    expect(matchDepartment("Mathematics", depts)?.id).toBe("1");
    expect(matchDepartment("English Language", depts)?.id).toBe("2");
    expect(matchDepartment("english", depts)?.id).toBe("2");
  });
  it("leaves it blank when the match is ambiguous or absent", () => {
    expect(matchDepartment("Biology", depts)).toBeNull();
  });
});

describe("teaching-now card visibility", () => {
  it("shows for school leaders and super admins viewing a school", async () => {
    const { assembleHomeCards } = await import("../assembler");
    for (const role of ["ADMIN", "SLT", "SUPER_ADMIN"] as const) {
      expect(assembleHomeCards({ role, enabledFeatures: ["OBSERVATIONS"] }).has("observe.teaching-now")).toBe(true);
    }
    expect(assembleHomeCards({ role: "TEACHER", enabledFeatures: ["OBSERVATIONS"] }).has("observe.teaching-now")).toBe(false);
  });
});
