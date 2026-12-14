import { expect, it } from "vitest";
import { summarizeSubjectProgress } from "../subjectProgress";
it("compares paired pupils and excludes missing KS2, absence and missing grades", () => {
  const results = [
    { studentId: "a", status: "PRESENT", normalizedScore: 6 / 9 },
    { studentId: "b", status: "PRESENT", normalizedScore: 2 / 9 },
    { studentId: "c", status: "ABSENT", normalizedScore: 1 },
    { studentId: "d", status: "PRESENT", normalizedScore: null },
  ];
  expect(summarizeSubjectProgress(results, new Map([["a", 50], ["b", null], ["c", 50]]))).toEqual({ count: 1, missingKs2: 1, averageGrade: 6, expectedGrade: 5, estimatedProgress: 1 });
});
it("includes zero grades and returns null for no eligible results", () => {
  expect(summarizeSubjectProgress([{ studentId: "a", status: "PRESENT", normalizedScore: 0 }], new Map([["a", 50]] )).estimatedProgress).toBe(-5);
  expect(summarizeSubjectProgress([], new Map()).estimatedProgress).toBeNull();
});
