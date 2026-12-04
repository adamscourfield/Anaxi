import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  students: vi.fn(),
  openFlags: vi.fn(),
  createMany: vi.fn(),
}));
vi.mock("@/lib/cronAuth", () => ({ assertCronAuthorized: mocks.auth }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    student: { findMany: mocks.students },
    studentChangeFlag: { findMany: mocks.openFlags, createMany: mocks.createMany },
  },
}));

import { GET } from "@/app/api/cron/compute-student-flags/route";

const DAY = 24 * 3600 * 1000;
const latest = new Date("2026-12-03T00:00:00Z");

/** 60 school-day snapshots: good attendance for most of the term, then a sharp drop. */
function decliningSnapshots() {
  return Array.from({ length: 60 }, (_, index) => {
    const snapshotDate = new Date(+latest - (59 - index) * 2 * DAY);
    const recent = +snapshotDate >= +latest - 7 * DAY;
    return { snapshotDate, attendancePct: recent ? 80 : 97, detentionsCount: 0, internalExclusionsCount: 0, suspensionsCount: 0, onCallsCount: 0, latenessCount: 0 };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-04T02:00:00Z"));
  mocks.auth.mockReturnValue(null);
  mocks.openFlags.mockResolvedValue([]);
  mocks.createMany.mockImplementation(async ({ data }: { data: unknown[] }) => ({ count: data.length }));
});

it("reads only recent snapshots for pupils who are still on roll", async () => {
  mocks.students.mockResolvedValueOnce([]);
  await GET(new Request("https://www.anaxi.io/api/cron/compute-student-flags"));
  const query = mocks.students.mock.calls[0][0];
  expect(query.where).toEqual({ status: { not: "ARCHIVED" } });
  const from: Date = query.select.snapshots.where.snapshotDate.gte;
  // 5 x 28-day window plus a 60-day margin.
  expect(Math.round((Date.now() - +from) / DAY)).toBe(200);
});

it("checks for duplicates once per batch and writes flags in one call", async () => {
  mocks.students.mockResolvedValueOnce([
    { id: "s1", tenantId: "t1", snapshots: decliningSnapshots() },
    { id: "s2", tenantId: "t1", snapshots: decliningSnapshots() },
  ]);
  const response = await GET(new Request("https://www.anaxi.io/api/cron/compute-student-flags"));
  const body = await response.json();
  expect(mocks.openFlags).toHaveBeenCalledOnce();
  expect(mocks.createMany).toHaveBeenCalledOnce();
  expect(body.scanned).toBe(2);
  expect(body.created).toBeGreaterThan(0);
  const keys = mocks.createMany.mock.calls[0][0].data.map((flag: { studentId: string; flagKey: string }) => `${flag.studentId}:${flag.flagKey}`);
  expect(keys).toContain("s1:ATTENDANCE_DROP_7D");
  expect(new Set(keys).size).toBe(keys.length);
});

it("does not raise a flag that is already open from the last 7 days", async () => {
  mocks.students.mockResolvedValueOnce([{ id: "s1", tenantId: "t1", snapshots: decliningSnapshots() }]);
  mocks.openFlags.mockResolvedValueOnce([{ tenantId: "t1", studentId: "s1", flagKey: "ATTENDANCE_DROP_7D" }]);
  await GET(new Request("https://www.anaxi.io/api/cron/compute-student-flags"));
  const keys = (mocks.createMany.mock.calls[0]?.[0].data ?? []).map((flag: { flagKey: string }) => flag.flagKey);
  expect(keys).not.toContain("ATTENDANCE_DROP_7D");
});
