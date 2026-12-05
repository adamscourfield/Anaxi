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

describe("planLessonQuery", () => {
  it("uses session staff and room when Arbor exposes them directly", () => {
    const plan = planLessonQuery(baseSchema(t("Session", [["id", "ID"], ["startDatetime", "String"], ["endDatetime", "String"], ["academicUnit", "AcademicUnit"], ["location", "Room"], ["staff", "Staff", "OBJECT", true]])));
    expect(plan.location).toEqual({ field: "location", via: null, nameField: "roomName" });
    expect(plan.staff).toEqual({ field: "staff", via: null });
    const query = buildLessonQuery(plan, "2026-12-07", "2026-12-08", 0, 500);
    expect(query).toContain('Session(page_size: 500, page_num: 0, startDatetime_after: "2026-12-07", startDatetime_before: "2026-12-08")');
    expect(query).toContain("location { roomName }");
  });

  it("follows join entities for staff and rooms", () => {
    const plan = planLessonQuery(baseSchema(
      t("Session", [["id", "ID"], ["startDatetime", "String"], ["endDatetime", "String"], ["academicUnit", "AcademicUnit"], ["sessionLocations", "SessionLocation", "OBJECT", true], ["sessionStaff", "SessionStaff", "OBJECT", true]]),
      { SessionLocation: t("SessionLocation", [["id", "ID"], ["room", "Room"]]), SessionStaff: t("SessionStaff", [["id", "ID"], ["staff", "Staff"]]) },
    ));
    expect(plan.location).toEqual({ field: "sessionLocations", via: "room", nameField: "roomName" });
    expect(plan.staff).toEqual({ field: "sessionStaff", via: "staff" });
  });

  it("falls back to the class's timetabled staff", () => {
    const plan = planLessonQuery(baseSchema(t("Session", [["id", "ID"], ["startDatetime", "String"], ["endDatetime", "String"], ["academicUnit", "AcademicUnit"]])));
    expect(plan.staff).toEqual({ unitField: "timetabledStaffByDateRange" });
    expect(plan.location).toBeNull();
  });

  it("marks plans made despite refused lookups as partial", () => {
    const session = t("Session", [["id", "ID"], ["startDatetime", "String"], ["endDatetime", "String"], ["academicUnit", "AcademicUnit"], ["location", "Room"]]);
    expect(planLessonQuery(baseSchema(session)).partial).toBe(false);
    const plan = planLessonQuery({ ...baseSchema(session, { Room: null }), errors: { Room: "Internal server error" } });
    expect(plan.partial).toBe(true);
    expect(plan.location).toBeNull();
  });

  it("refuses an unfiltered or missing Session", () => {
    const session = t("Session", [["id", "ID"], ["startDatetime", "String"], ["endDatetime", "String"], ["academicUnit", "AcademicUnit"]]);
    expect(() => planLessonQuery({ ...baseSchema(session), rootArgs: ["page_size"] })).toThrow(/filtered by date/);
    expect(() => planLessonQuery({ rootArgs: null, types: {} })).toThrow(/does not expose Session/);
  });
});

describe("parseLessonRows", () => {
  it("maps rows to lessons with rooms, subjects and unique staff", () => {
    const plan = planLessonQuery(baseSchema(
      t("Session", [["id", "ID"], ["startDatetime", "String"], ["endDatetime", "String"], ["academicUnit", "AcademicUnit"], ["sessionStaff", "SessionStaff", "OBJECT", true], ["location", "Room"]]),
      { SessionStaff: t("SessionStaff", [["staff", "Staff"]]) },
    ));
    const lessons = parseLessonRows([
      {
        id: 7,
        startDatetime: "2026-12-07 09:05:00",
        endDatetime: "2026-12-07 10:05:00",
        academicUnit: { id: "u1", displayName: "10X/Ma1", subject: { displayName: "Mathematics" } },
        location: { roomName: "M4" },
        sessionStaff: [{ staff: person("s1", "Ada", "Lovelace") }, { staff: person("s1", "Ada", "Lovelace") }],
      },
      { id: 8, startDatetime: "2026-12-07 09:05:00", endDatetime: "2026-12-07 10:05:00", academicUnit: { id: "u2", displayName: "Tutor", subject: null }, sessionStaff: [] },
    ], plan);
    expect(lessons).toEqual([{ id: "7", start: "2026-12-07T09:05", end: "2026-12-07T10:05", className: "10X/Ma1", subject: "Mathematics", room: "M4", staff: [{ id: "s1", fullName: "Ada Lovelace" }] }]);
  });
});
