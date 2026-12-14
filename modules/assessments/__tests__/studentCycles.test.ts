import { describe, expect, it } from "vitest";
import { selectStudentCycle } from "../studentCycles";

describe("student cycle selection", () => {
  const cycles = [{ id: "new", label: "Autumn 2026" }, { id: "old", label: "Summer 2025" }];
  it("defaults to the most recent cycle", () => {
    expect(selectStudentCycle(cycles, null)?.id).toBe("new");
  });
  it("allows viewing a historical cycle", () => {
    expect(selectStudentCycle(cycles, "old")?.id).toBe("old");
  });
  it("does not select an unavailable or other-school cycle", () => {
    expect(selectStudentCycle(cycles, "other-school")?.id).toBe("new");
  });
  it("handles students without recorded results", () => {
    expect(selectStudentCycle([], null)).toBeNull();
  });
});
