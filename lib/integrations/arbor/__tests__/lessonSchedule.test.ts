import { describe, expect, it } from "vitest";
import { arborWallTime, buildLessonQuery, parseLessonRows, planLessonQuery, type IntrospectedType, type LessonSchema } from "../lessonSchedule";

const t = (name: string, fields: Array<[string, string | null, string?, boolean?]>): IntrospectedType => ({
  name,
  fields: fields.map(([n, typeName, kind = typeName && /^[A-Z]/.test(typeName) && !["String", "Int", "ID", "Boolean"].includes(typeName) ? "OBJECT" : "SCALAR", isList = false]) => ({ name: n, typeName, kind, isList })),
});

const baseSchema = (session: IntrospectedType, extra: Record<string, IntrospectedType | null> = {}): LessonSchema => ({
  rootArgs: ["page_size", "page_num", "startDatetime_after", "startDatetime_before"],
  types: {
    Session: session,
    AcademicUnit: t("AcademicUnit", [["id", "ID"], ["displayName", "String"], ["subject", "Subject"], ["staff", "Staff", "OBJECT", true], ["timetabledStaffByDateRange", "Staff", "OBJECT", true]]),
    Room: t("Room", [["id", "ID"], ["roomName", "String"]]),
    ...extra,
  },
});

const person = (id: string, first: string, last: string) => ({ id, legalFirstName: first, legalLastName: last, preferredFirstName: null, preferredLastName: null });

describe("arborWallTime", () => {
  it("keeps offset-less Arbor times as London wall time", () => {
    expect(arborWallTime("2026-06-15 09:05:00")).toBe("2026-06-15T09:05");
  });
  it("converts offset times into London time, including BST", () => {
    expect(arborWallTime("2026-06-15T08:05:00Z")).toBe("2026-06-15T09:05");
    expect(arborWallTime("2026-12-07T09:05:00+00:00")).toBe("2026-12-07T09:05");
  });
  it("rejects junk", () => {
    expect(arborWallTime("tomorrow")).toBeNull();
    expect(arborWallTime(null)).toBeNull();
  });
});

// Field lists as Goresbrook's Arbor reported them (God Mode probe, Dec 2026).
const arborSession = t("Session", [
  ["id", "ID"], ["startDatetime", "DateTime", "SCALAR"], ["endDatetime", "DateTime", "SCALAR"], ["sessionName", "String"],
  ["locationText", "String"], ["location", "UnionSessionLocation", "UNION"], ["locationDisplayName", "String"],
  ["academicUnit", "AcademicUnit"], ["timetableSlot", "TimetableSlot"], ["staff", "EntityModelBase", "OBJECT", true],
]);
const arborSlot = t("TimetableSlot", [["id", "ID"], ["timetableSlotStaff", "TimetableSlotStaff", "OBJECT", true]]);
const arborSlotStaff = t("TimetableSlotStaff", [["staff", "Staff"], ["effectiveDate", "Date", "SCALAR"], ["endDate", "Date", "SCALAR"]]);

describe("planLessonQuery", () => {
  it("uses Arbor's text room fields and the session's own staff, reading only Staff entries", () => {
    const plan = planLessonQuery(baseSchema(arborSession, { TimetableSlot: arborSlot, TimetableSlotStaff: arborSlotStaff, EntityModelBase: t("EntityModelBase", [["id", "ID"], ["displayName", "String"]]) }));
    expect(plan.location).toEqual({ kind: "text", fields: ["locationDisplayName", "locationText"] });
    expect(plan.staff).toEqual({ kind: "session", field: "staff", generic: true, via: null });
    const query = buildLessonQuery(plan, "2026-12-07", "2026-12-08", 0, 500);
    expect(query).toContain('Session(page_size: 500, page_num: 0, startDatetime_after: "2026-12-07", startDatetime_before: "2026-12-08")');
    expect(query).toContain("locationDisplayName locationText");
    expect(query).toContain("staff { id entityType displayName }");
    expect(query).not.toContain("timetabledStaffByDateRange");
  });

  it("follows the timetable slot's staff when the session has no staff list", () => {
    const session = t("Session", [["id", "ID"], ["startDatetime", "String"], ["endDatetime", "String"], ["academicUnit", "AcademicUnit"], ["timetableSlot", "TimetableSlot"]]);
    const plan = planLessonQuery(baseSchema(session, { TimetableSlot: arborSlot, TimetableSlotStaff: arborSlotStaff }));
    expect(plan.staff).toEqual({ kind: "slot", slotField: "timetableSlot", listField: "timetableSlotStaff" });
  });

  it("falls back to the class's timetabled staff as a last resort", () => {
    const plan = planLessonQuery(baseSchema(t("Session", [["id", "ID"], ["startDatetime", "String"], ["endDatetime", "String"], ["academicUnit", "AcademicUnit"]])));
    expect(plan.staff).toEqual({ kind: "unit", unitField: "timetabledStaffByDateRange" });
    expect(plan.location).toBeNull();
  });

  it("marks plans made despite refused lookups as partial", () => {
    expect(planLessonQuery(baseSchema(arborSession)).partial).toBe(false);
    expect(planLessonQuery({ ...baseSchema(arborSession), errors: { SessionStaff: "Internal server error" } }).partial).toBe(true);
  });

  it("refuses an unfiltered or missing Session", () => {
    expect(() => planLessonQuery({ ...baseSchema(arborSession), rootArgs: ["page_size"] })).toThrow(/filtered by date/);
    expect(() => planLessonQuery({ rootArgs: null, types: {} })).toThrow(/does not expose Session/);
  });
});

describe("parseLessonRows", () => {
  it("reads rooms from text and keeps only Staff entries (by entityType) from the session", () => {
    const plan = planLessonQuery(baseSchema(arborSession));
    const lessons = parseLessonRows([
      {
        id: 7, startDatetime: "2026-12-07 09:05:00", endDatetime: "2026-12-07 10:05:00", sessionName: "10X/Ma1",
        locationDisplayName: "", locationText: "M4",
        academicUnit: { id: "u1", displayName: "10X/Ma1", subject: { displayName: "Mathematics" } },
        staff: [{ id: "s1", entityType: "Staff", displayName: "Ada Lovelace" }, { id: "g1", entityType: "Guardian", displayName: "Parent" }, { id: "s1", entityType: "Staff", displayName: "Ada Lovelace" }],
      },
      { id: 8, startDatetime: "2026-12-07 09:05:00", endDatetime: "2026-12-07 10:05:00", academicUnit: { id: "u2", displayName: "Tutor", subject: null }, staff: [{ id: "g2", entityType: "Guardian", displayName: "Parent" }] },
    ], plan);
    expect(lessons).toEqual([{ id: "7", start: "2026-12-07T09:05", end: "2026-12-07T10:05", className: "10X/Ma1", subject: "Mathematics", room: "M4", staff: [{ id: "s1", fullName: "Ada Lovelace" }] }]);
  });

  it("keeps only slot staff whose allocation covers the lesson date", () => {
    const session = t("Session", [["id", "ID"], ["startDatetime", "String"], ["endDatetime", "String"], ["academicUnit", "AcademicUnit"], ["timetableSlot", "TimetableSlot"]]);
    const plan = planLessonQuery(baseSchema(session, { TimetableSlot: arborSlot, TimetableSlotStaff: arborSlotStaff }));
    const [lesson] = parseLessonRows([{
      id: 1, startDatetime: "2026-12-07 09:05:00", endDatetime: "2026-12-07 10:05:00",
      academicUnit: { id: "u", displayName: "9A/En", subject: { displayName: "English" } },
      timetableSlot: { timetableSlotStaff: [
        { effectiveDate: "2025-09-01", endDate: "2026-07-20", staff: person("old", "Old", "Teacher") },
        { effectiveDate: "2026-09-01", endDate: null, staff: person("new", "New", "Teacher") },
        { effectiveDate: "2027-01-05", endDate: null, staff: person("future", "Future", "Teacher") },
      ] },
    }], plan);
    expect(lesson.staff.map((s) => s.id)).toEqual(["new"]);
  });
});
