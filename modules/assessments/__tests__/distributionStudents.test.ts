import { expect, it } from "vitest";
import { studentsInGradeBucket } from "../distributionStudents";

it("returns double award pupils without merging adjacent grade pairs", () => {
  const pupils = [{ rawValue: "8-8", score: 8 / 9 }, { rawValue: "8-7", score: 7.5 / 9 }];
  expect(studentsInGradeBucket(pupils, "8-8", "GCSE")).toEqual([pupils[0]]);
  expect(studentsInGradeBucket(pupils, "8-7", "GCSE")).toEqual([pupils[1]]);
});
it("matches named vocational GCSE grades even without a numeric score", () => {
  const pupil = { rawValue: "D2", score: null };
  expect(studentsInGradeBucket([pupil], "D2", "GCSE")).toEqual([pupil]);
});
it("retains numeric GCSE rounding and excludes missing scores", () => {
  const pupils = [{ rawValue: "7.8", score: 7.8 / 9 }, { rawValue: "", score: null }];
  expect(studentsInGradeBucket(pupils, "8", "GCSE")).toEqual([pupils[0]]);
});
it("matches A-level labels ignoring case and whitespace", () => {
  const pupil = { rawValue: " a* ", score: 1 };
  expect(studentsInGradeBucket([pupil], "A*", "A_LEVEL")).toEqual([pupil]);
});
