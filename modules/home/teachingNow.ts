import { prisma } from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { decryptCredentials } from "@/lib/integrationSecrets";
import { listArborLessonsOnDate, londonWallClock, type ArborLesson, type LessonQueryPlan } from "@/lib/integrations/arbor/lessonSchedule";
import type { ArborCredentials } from "@/lib/integrations/arbor/types";

export type TeachingNowLesson = {
  lessonId: string;
  teacherId: string;
  teacherName: string;
  className: string;
  subject: string;
  room: string | null;
  start: string; // "HH:MM"
  end: string;
  lastObservedAt: string | null; // ISO
  daysSinceObserved: number | null;
};

export type TeachingNowResult =
  | { status: "not-connected" }
  | { status: "unavailable"; message: string }
  | { status: "ok"; now: TeachingNowLesson[]; next: TeachingNowLesson[]; nextStart: string | null; date: string; fetchedAt: string };

const CACHE_TTL_MS = 10 * 60 * 1000;
const lessonCache = new Map<string, { at: number; lessons: ArborLesson[] }>();
const planCache = new Map<string, LessonQueryPlan>();

/** Lessons in progress at `nowWall`, and those starting at the next start time today. */
export function splitNowAndNext(lessons: ArborLesson[], nowWall: string) {
  const now = lessons.filter((l) => l.start <= nowWall && nowWall < l.end);
  const nextStart = lessons.map((l) => l.start).filter((s) => s > nowWall).sort()[0] ?? null;
  const next = nextStart ? lessons.filter((l) => l.start === nextStart) : [];
  return { now, next, nextStart };
}

/**
 * Who most needs a visit: teachers never observed come first, then the longest
 * since their last observation. Ties keep the timetable order by name.
 */
export function rankForObservation<T extends { daysSinceObserved: number | null; teacherName: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const da = a.daysSinceObserved ?? Number.POSITIVE_INFINITY;
    const db = b.daysSinceObserved ?? Number.POSITIVE_INFINITY;
    if (da !== db) return db - da;
    return a.teacherName.localeCompare(b.teacherName);
  });
}

async function lessonsForIntegration(integration: { id: string; credentialsCiphertext: string }, date: string, force: boolean) {
  const key = `${integration.id}:${date}`;
  const cached = lessonCache.get(key);
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached;
  const credentials = decryptCredentials<ArborCredentials>(integration.credentialsCiphertext);
  const { lessons, plan } = await listArborLessonsOnDate(credentials, date, planCache.get(integration.id));
  // A plan made while Arbor refused some lookups may lack rooms; plan again next time.
  if (plan.partial) planCache.delete(integration.id);
  else planCache.set(integration.id, plan);
  const entry = { at: Date.now(), lessons };
  lessonCache.set(key, entry);
  return entry;
}

export async function getTeachingNow(tenantId: string, instant: Date = new Date(), options: { force?: boolean } = {}): Promise<TeachingNowResult> {
  const db = prisma as any;
  const link = await db.sharedIntegrationSchool.findFirst({
    where: { tenantId, enabled: true, integration: { provider: "ARBOR", status: "CONNECTED", credentialsCiphertext: { not: null } } },
    select: { integration: { select: { id: true, credentialsCiphertext: true } } },
  });
  if (!link?.integration) return { status: "not-connected" };

  const nowWall = londonWallClock(instant);
  const date = nowWall.slice(0, 10);
  let entry: { at: number; lessons: ArborLesson[] };
  try {
    entry = await lessonsForIntegration(link.integration, date, Boolean(options.force));
  } catch (error) {
    planCache.delete(link.integration.id);
    const message = error instanceof Error ? error.message : "Unknown Arbor error";
    logger.warn("home.teachingNow.arborFailed", { tenantId, message });
    return { status: "unavailable", message };
  }

  // One Arbor instance can serve several Anaxi schools, so only keep staff who
  // are linked users in this school.
  const staffIds = [...new Set(entry.lessons.flatMap((l) => l.staff.map((s) => s.id)))];
  const users: Array<{ id: string; fullName: string; externalId: string }> = staffIds.length
    ? await db.user.findMany({
        where: { tenantId, isActive: true, dataSource: "ARBOR", externalId: { in: staffIds } },
        select: { id: true, fullName: true, externalId: true },
      })
    : [];
  const userByStaff = new Map(users.map((u) => [u.externalId, u]));

  const lastObserved: Array<{ observedTeacherId: string; _max: { observedAt: Date | null } }> = users.length
    ? await db.observation.groupBy({
        by: ["observedTeacherId"],
        where: { tenantId, observedTeacherId: { in: users.map((u) => u.id) } },
        _max: { observedAt: true },
      })
    : [];
  const lastByUser = new Map(lastObserved.map((r) => [r.observedTeacherId, r._max.observedAt]));

  const toRows = (lessons: ArborLesson[]): TeachingNowLesson[] => {
    const seen = new Set<string>();
    return lessons.flatMap((lesson) =>
      lesson.staff.flatMap((staff) => {
        const user = userByStaff.get(staff.id);
        const key = `${user?.id}:${lesson.id}`;
        if (!user || seen.has(key)) return [];
        seen.add(key);
        const last = lastByUser.get(user.id) ?? null;
        return [{
          lessonId: lesson.id,
          teacherId: user.id,
          teacherName: user.fullName,
          className: lesson.className,
          subject: lesson.subject,
          room: lesson.room,
          start: lesson.start.slice(11),
          end: lesson.end.slice(11),
          lastObservedAt: last ? new Date(last).toISOString() : null,
          daysSinceObserved: last ? Math.max(0, Math.floor((instant.getTime() - new Date(last).getTime()) / 86400000)) : null,
        }];
      }),
    );
  };

  // Work out "next" from this school's lessons only: a shared Arbor instance may
  // run a sister school on different bell times.
  const ownLessons = entry.lessons.filter((lesson) => lesson.staff.some((staff) => userByStaff.has(staff.id)));
  const { now, next, nextStart } = splitNowAndNext(ownLessons, nowWall);
  return {
    status: "ok",
    now: rankForObservation(toRows(now)),
    next: rankForObservation(toRows(next)),
    nextStart: nextStart ? nextStart.slice(11) : null,
    date,
    fetchedAt: new Date(entry.at).toISOString(),
  };
}
