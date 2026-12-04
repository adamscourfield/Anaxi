import { describe, expect, it, vi } from "vitest";
import { assessmentFreshness, feedFreshness, runArborHealthScan, type SyncRunSummary } from "@/lib/integrations/arbor/healthScan";
import { diffCatalogue, toCatalogueDefinitions } from "@/lib/integrations/arbor/assessmentCatalogue";

const now = new Date("2026-12-04T09:30:00Z");
const hoursAgo = (hours: number) => new Date(+now - hours * 3_600_000);
const run = (status: string, startedHoursAgo: number, finished = true): SyncRunSummary => ({
  status,
  startedAt: hoursAgo(startedHoursAgo),
  finishedAt: finished ? hoursAgo(startedHoursAgo - 0.1) : null,
  errorSummary: status === "FAILED" ? "Arbor returned 503" : null,
  recordsCreated: 0,
  recordsUpdated: 10,
});

function healthyClient() {
  return {
    verifyConnection: vi.fn().mockResolvedValue(undefined),
    listStudents: vi.fn().mockResolvedValue([{ id: "student-1" }]),
    listStaff: vi.fn().mockResolvedValue([{ id: "staff-1" }]),
    listTeachingGroups: vi.fn().mockResolvedValue([{ id: "group-1" }]),
    listAttendanceRecords: vi.fn().mockResolvedValue([{ id: "mark-1" }]),
    verifyBehaviourAccess: vi.fn().mockResolvedValue({ pointAwards: 1, detentions: 1, internalExclusions: 1, suspensions: 0 }),
    verifyAssessmentAccess: vi.fn().mockResolvedValue(1),
    verifyStudentPhotoAccess: vi.fn().mockResolvedValue(undefined),
    inspectStaffAbsenceAccess: vi.fn().mockResolvedValue({ fields: ["id"], writeOperations: [] }),
    listAllAssessmentDefinitions: vi.fn().mockResolvedValue([
      { id: "a1", displayName: "P8 GCSE English Autumn", assessmentName: null, assessmentShortName: null },
      { id: "a2", displayName: "P8 GCSE Maths Autumn", assessmentName: null, assessmentShortName: null },
    ]),
  };
}

describe("feedFreshness", () => {
  it("is up to date after a recent success", () => {
    expect(feedFreshness(run("SUCCESS", 3), run("SUCCESS", 3), now).state).toBe("ok");
  });
  it("is stale when the last success is older than 36 hours, even if no run failed", () => {
    const result = feedFreshness(run("SUCCESS", 24 * 5), run("SUCCESS", 24 * 5), now);
    expect(result.state).toBe("stale");
    expect(result.message).toMatch(/5 days ago/);
  });
  it("reports a run left RUNNING for over an hour as timed out", () => {
    expect(feedFreshness(run("RUNNING", 3, false), run("SUCCESS", 27), now).state).toBe("stuck");
  });
  it("surfaces the error from a failed latest run", () => {
    const result = feedFreshness(run("FAILED", 2), run("SUCCESS", 26), now);
    expect(result.state).toBe("failing");
    expect(result.message).toBe("Arbor returned 503");
  });
  it("distinguishes a feed that has never run", () => {
    expect(feedFreshness(null, null, now).state).toBe("never");
  });
});

describe("assessmentFreshness", () => {
  it("flags approved sheets that have stopped importing", () => {
    const result = assessmentFreshness({ approvedCycles: 3, remainingSheets: 12, lastImportAt: hoursAgo(24 * 30), catalogueRefreshedAt: null }, now);
    expect(result.state).toBe("stale");
    expect(result.message).toMatch(/12 approved sheets are waiting/);
  });
  it("explains that nothing imports until a cycle is approved", () => {
    expect(assessmentFreshness({ approvedCycles: 0, remainingSheets: 0, lastImportAt: null, catalogueRefreshedAt: null }, now).state).toBe("untracked");
  });
});

describe("assessment catalogue", () => {
  it("keeps only tracked families and reports new and removed definitions", () => {
    const fresh = toCatalogueDefinitions([
      { id: "a1", displayName: "P8 GCSE English Autumn", assessmentName: null, assessmentShortName: null },
      { id: "x", displayName: "Reading age check", assessmentName: null, assessmentShortName: null },
    ]);
    expect(fresh.map((definition) => definition.id)).toEqual(["a1"]);
    const { added, removed } = diffCatalogue([{ id: "old", label: "Old mock" }], fresh);
    expect(added.map((definition) => definition.id)).toEqual(["a1"]);
    expect(removed.map((definition) => definition.id)).toEqual(["old"]);
  });
});

describe("runArborHealthScan", () => {
  it("probes every feed and lists assessments Anaxi has not saved yet", async () => {
    const client = healthyClient();
    const result = await runArborHealthScan(client, [{ id: "a1", label: "P8 GCSE English Autumn" }], () => now);
    expect(result.probes.map((probe) => probe.feed)).toEqual(["connection", "students", "staff", "timetable", "attendance", "behaviour", "assessments", "photos", "leave"]);
    expect(result.probes.every((probe) => probe.ok)).toBe(true);
    expect(client.verifyStudentPhotoAccess).toHaveBeenCalledWith("student-1");
    expect(result.catalogue.added.map((definition) => definition.id)).toEqual(["a2"]);
  });

  it("keeps scanning other feeds when one is blocked", async () => {
    const client = healthyClient();
    client.verifyBehaviourAccess.mockRejectedValue(new Error("Permission denied for DetentionSession"));
    const result = await runArborHealthScan(client, [], () => now);
    const behaviour = result.probes.find((probe) => probe.feed === "behaviour");
    expect(behaviour?.ok).toBe(false);
    expect(behaviour?.detail).toMatch(/permissions/);
    expect(result.probes.find((probe) => probe.feed === "leave")?.ok).toBe(true);
  });

  it("does not report photos as blocked because a sampled pupil has no photo", async () => {
    const client = healthyClient();
    client.listStudents.mockResolvedValue([{ id: "no-photo" }, { id: "has-photo" }]);
    client.verifyStudentPhotoAccess.mockImplementation(async (id: string) => {
      if (id === "no-photo") throw new Error("Arbor photo endpoint returned HTTP 404.");
    });
    const photos = (await runArborHealthScan(client, [], () => now)).probes.find((probe) => probe.feed === "photos");
    expect(photos).toMatchObject({ ok: true, detail: "Photo access granted." });
  });

  it("reports photo access as unconfirmed, not blocked, when no sampled pupil has a photo", async () => {
    const client = healthyClient();
    client.verifyStudentPhotoAccess.mockRejectedValue(new Error("Arbor photo endpoint returned HTTP 404."));
    const photos = (await runArborHealthScan(client, [], () => now)).probes.find((probe) => probe.feed === "photos");
    expect(photos?.ok).toBe(true);
    expect(photos?.detail).toMatch(/could not be confirmed/);
  });

  it("still reports a refused photo request as blocked", async () => {
    const client = healthyClient();
    client.verifyStudentPhotoAccess.mockRejectedValue(new Error("Arbor photo endpoint returned HTTP 403."));
    const photos = (await runArborHealthScan(client, [], () => now)).probes.find((probe) => probe.feed === "photos");
    expect(photos?.ok).toBe(false);
  });

  it("stops after a failed connection rather than repeating the same failure", async () => {
    const client = healthyClient();
    client.verifyConnection.mockRejectedValue(new Error("401 Unauthorized"));
    const result = await runArborHealthScan(client, [], () => now);
    expect(result.probes).toHaveLength(1);
    expect(result.probes[0].detail).toMatch(/credentials/);
    expect(client.listStudents).not.toHaveBeenCalled();
  });
});
