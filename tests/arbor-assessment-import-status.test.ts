import { describe, expect, it } from "vitest";
import { cycleSchoolStatus, definitionsToImport, isDefinitionCurrent, readOutcomes, type DefinitionImportOutcome } from "@/lib/integrations/arbor/assessmentImportStatus";

const now = new Date("2026-12-04T20:00:00Z");
const hoursAgo = (hours: number) => new Date(+now - hours * 3_600_000).toISOString();
const outcome = (imported: number, hours: number, extra: Partial<DefinitionImportOutcome> = {}): DefinitionImportOutcome => ({
  at: hoursAgo(hours), imported, reviewedMarks: imported, unlinkedStudents: 0, unmappedCohorts: 0, missingOwners: 0, ...extra,
});

describe("definitionsToImport", () => {
  const approved = [{ id: "new" }, { id: "empty-recent" }, { id: "empty-old" }, { id: "done" }, { id: "stale" }];
  const outcomes = {
    "empty-recent": outcome(0, 2),
    "empty-old": outcome(0, 30),
    done: outcome(120, 24),
    stale: outcome(80, 24 * 8),
  };

  it("does not treat a sheet that imported nothing as done", () => {
    expect(isDefinitionCurrent(outcome(0, 1), now)).toBe(false);
    expect(isDefinitionCurrent(outcome(5, 1), now)).toBe(true);
  });

  it("on schedule: new sheets first, then due retries and weekly refreshes; skips a fresh empty attempt", () => {
    expect(definitionsToImport(approved, outcomes, now, false).map((d) => d.id)).toEqual(["new", "stale", "empty-old"]);
  });

  it("manual import retries every sheet that is not current", () => {
    expect(definitionsToImport(approved, outcomes, now, true).map((d) => d.id)).toEqual(["new", "stale", "empty-old", "empty-recent"]);
  });

  it("re-reads sheets from the old 'attempted' list once, since it recorded attempts not results", () => {
    expect(definitionsToImport([{ id: "legacy" }], readOutcomes(undefined), now, false).map((d) => d.id)).toEqual(["legacy"]);
  });
});

describe("cycleSchoolStatus", () => {
  it("reports results that reached the school", () => {
    const status = cycleSchoolStatus({ approved: true, resultCount: 240, schoolNames: ["Goresbrook"], outcomes: [] });
    expect(status).toEqual({ state: "in-school", message: "240 results in Goresbrook." });
  });

  it("says an unapproved cycle will not import", () => {
    expect(cycleSchoolStatus({ approved: false, resultCount: 0, schoolNames: [], outcomes: [] }).state).toBe("not-approved");
  });

  it("says an approved cycle is waiting when nothing has been attempted", () => {
    expect(cycleSchoolStatus({ approved: true, resultCount: 0, schoolNames: [], outcomes: [undefined] }).state).toBe("waiting");
  });

  it("explains marks not yet entered in Arbor", () => {
    const status = cycleSchoolStatus({ approved: true, resultCount: 0, schoolNames: [], outcomes: [outcome(0, 3)] });
    expect(status.message).toMatch(/no graded marks/);
  });

  it("explains pupils who are not linked to Anaxi students", () => {
    const status = cycleSchoolStatus({ approved: true, resultCount: 0, schoolNames: [], outcomes: [outcome(0, 3, { reviewedMarks: 30, unlinkedStudents: 30 })] });
    expect(status.message).toMatch(/30 Arbor pupils are not linked/);
  });

  it("explains a school with no active staff owner", () => {
    const status = cycleSchoolStatus({ approved: true, resultCount: 0, schoolNames: [], outcomes: [outcome(0, 3, { reviewedMarks: 30, missingOwners: 30 })] });
    expect(status.message).toMatch(/no active staff account/);
  });
});
