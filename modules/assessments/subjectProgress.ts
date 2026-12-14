export function summarizeSubjectProgress(
  results: Array<{ studentId: string; status: string; normalizedScore: number | null }>,
  expectedByStudent: Map<string, number | null>,
) {
  const present = new Map(results.filter((r) => r.status === "PRESENT" && r.normalizedScore !== null).map((r) => [r.studentId, r]));
  const paired = [...present.values()].flatMap((r) => {
    const expected = expectedByStudent.get(r.studentId);
    return expected == null ? [] : [{ actual: Math.max(0, Math.min(9, r.normalizedScore! * 9)), expected: expected / 10 }];
  });
  const mean = (values: number[]) => values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length * 100) / 100 : null;
  return {
    count: paired.length,
    missingKs2: present.size - paired.length,
    averageGrade: mean(paired.map((r) => r.actual)),
    expectedGrade: mean(paired.map((r) => r.expected)),
    estimatedProgress: mean(paired.map((r) => r.actual - r.expected)),
  };
}
