import { NextResponse } from "next/server";
import { assertCronAuthorized } from "@/lib/cronAuth";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { computeFlags, FLAG_WINDOW_OPTIONS_DAYS } from "@/modules/students/flags";

const BATCH_SIZE = 200;
const DAY_MS = 24 * 3600 * 1000;
const DUPLICATE_WINDOW_MS = 7 * DAY_MS;
// The widest flag window compares the last 28 days with the 112 days before
// it (5 x 28 in total). Reading every snapshot since records began made this
// job outgrow its time limit once nightly Arbor attendance arrived (about 2,300
// new rows a night), so it 504'd and failed the whole Arbor nightly workflow.
// A margin is kept so a student whose latest snapshot is up to 60 days old is
// still assessed against a complete baseline.
const SNAPSHOT_LOOKBACK_DAYS = 5 * Math.max(...FLAG_WINDOW_OPTIONS_DAYS) + 60;

// Waits for the whole run; it should now finish well inside this.
export const maxDuration = 300;

/** Flags are computed per rolling window; the window is folded into the key so a
 * 7-day spike and a 28-day spike on the same metric don't dedupe each other out. */
function windowedFlagKey(flagKey: string, windowDays: number): string {
  return `${flagKey}_${windowDays}D`;
}

export async function POST(req: Request) {
  const denied = assertCronAuthorized(req);
  if (denied) return denied;

  let created = 0;
  let scanned = 0;
  let cursor: string | undefined;
  const snapshotsFrom = new Date(Date.now() - SNAPSHOT_LOOKBACK_DAYS * DAY_MS);

  for (;;) {
    const students = await prisma.student.findMany({
      take: BATCH_SIZE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: { id: "asc" },
      // Archived pupils never surface flags, so do not spend the run on them.
      where: { status: { not: "ARCHIVED" } },
      select: {
        id: true,
        tenantId: true,
        snapshots: {
          where: { snapshotDate: { gte: snapshotsFrom } },
          orderBy: { snapshotDate: "asc" },
          select: { snapshotDate: true, attendancePct: true, detentionsCount: true, internalExclusionsCount: true, suspensionsCount: true, onCallsCount: true, latenessCount: true },
        },
      },
    });

    if (!students.length) break;

    // One query per batch for the 7-day duplicate check, rather than one per flag.
    const openFlags = await prisma.studentChangeFlag.findMany({
      where: {
        studentId: { in: students.map((student) => student.id) },
        resolvedAt: null,
        createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_MS) },
      },
      select: { tenantId: true, studentId: true, flagKey: true },
    });
    const openFlagKeys = new Set(openFlags.map((flag) => `${flag.tenantId}:${flag.studentId}:${flag.flagKey}`));
    const toCreate: Prisma.StudentChangeFlagCreateManyInput[] = [];

    for (const student of students) {
      scanned += 1;
      if (!student.snapshots.length) continue;

      const snapshotMetrics = student.snapshots.map((s) => ({
        snapshotDate: new Date(s.snapshotDate),
        attendancePct: Number(s.attendancePct),
        detentionsCount: s.detentionsCount,
        internalExclusionsCount: s.internalExclusionsCount,
        suspensionsCount: s.suspensionsCount,
        onCallsCount: s.onCallsCount,
        latenessCount: s.latenessCount,
      }));
      const latestDate = new Date(student.snapshots[student.snapshots.length - 1].snapshotDate);

      for (const windowDays of FLAG_WINDOW_OPTIONS_DAYS) {
        const flags = computeFlags(snapshotMetrics, windowDays);
        if (!flags.length) continue;

        const currentFrom = new Date(+latestDate - windowDays * 24 * 3600 * 1000);
        const baselineFrom = new Date(+latestDate - 5 * windowDays * 24 * 3600 * 1000);
        const baselineTo = new Date(+latestDate - (windowDays + 1) * 24 * 3600 * 1000);

        for (const flag of flags) {
          const flagKey = windowedFlagKey(flag.flagKey, windowDays);
          const key = `${student.tenantId}:${student.id}:${flagKey}`;
          if (openFlagKeys.has(key)) continue;
          openFlagKeys.add(key);
          toCreate.push({
            tenantId: student.tenantId,
            studentId: student.id,
            flagKey,
            severity: flag.severity,
            baselineFrom,
            baselineTo,
            currentFrom,
            currentTo: latestDate,
            detailsJson: { ...flag.details, windowDays },
          });
        }
      }
    }

    if (toCreate.length) {
      const result = await prisma.studentChangeFlag.createMany({ data: toCreate });
      created += result.count;
    }

    cursor = students[students.length - 1].id;
    if (students.length < BATCH_SIZE) break;
  }

  return NextResponse.json({ created, scanned });
}

/** Vercel Cron always triggers via GET. */
export const GET = POST;
