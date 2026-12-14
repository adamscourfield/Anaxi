/** Cycles arrive in assessment-date order, newest first. Unknown IDs use the latest. */
export function selectStudentCycle<T extends { id: string }>(cycles: T[], requestedId: string | null): T | null {
  return cycles.find((cycle) => cycle.id === requestedId) ?? cycles[0] ?? null;
}
