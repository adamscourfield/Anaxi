import type { GradeFormat } from "@prisma/client";

/** Match the same raw-label or numeric buckets used by the subject distribution. */
export function studentsInGradeBucket<T extends { rawValue: string; score: number | null }>(
  students: T[], grade: string, format: GradeFormat,
): T[] {
  const namedGcse = format === "GCSE" && students.some((student) => /-|^[PMD]/i.test(student.rawValue));
  if (namedGcse) return students.filter((student) => student.rawValue === grade);
  if (format === "GCSE") {
    const numericGrade = Number(grade);
    return students.filter((student) => student.score !== null && Math.round(student.score * 9) === numericGrade);
  }
  return students.filter((student) => student.rawValue.trim().toUpperCase() === grade.trim().toUpperCase());
}
