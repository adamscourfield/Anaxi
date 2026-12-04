import type { ArborClient } from "@/lib/integrations/arbor/client";
import { diffCatalogue, toCatalogueDefinitions, type CatalogueDefinition } from "@/lib/integrations/arbor/assessmentCatalogue";

/**
 * Arbor health scan: one read-only pass over every Arbor feed Anaxi uses.
 *
 * Two independent questions per feed:
 * 1. Can Anaxi still read it from Arbor right now? (live probe, at scan time)
 * 2. Has Anaxi actually pulled fresh data recently? (sync-run history, at render)
 *
 * A feed can pass (1) and still fail (2): the credentials work but the
 * scheduled job is not running. That is exactly how assessments went unsynced
 * for weeks without any alert, so the panel shows both.
 */

export const HEALTH_FEEDS = ["connection", "students", "staff", "timetable", "attendance", "behaviour", "assessments", "photos", "leave"] as const;
export type HealthFeed = (typeof HEALTH_FEEDS)[number];

export const HEALTH_FEED_LABEL: Record<HealthFeed, string> = {
  connection: "Connection",
  students: "Students",
  staff: "Staff",
  timetable: "Timetable and classes",
  attendance: "Attendance",
  behaviour: "Behaviour",
  assessments: "Assessments",
  photos: "Photos",
  leave: "Leave of absence",
};

/** Which sync-run log each feed writes to. Feeds without one have no freshness. */
export const HEALTH_FEED_ENTITY: Partial<Record<HealthFeed, "STUDENTS" | "STAFF" | "TIMETABLE" | "ATTENDANCE" | "BEHAVIOUR">> = {
  students: "STUDENTS",
  staff: "STAFF",
  timetable: "TIMETABLE",
  attendance: "ATTENDANCE",
  behaviour: "BEHAVIOUR",
};

/** Pupils tried for the photo check, since some have no photo in Arbor. */
const PHOTO_SAMPLE_SIZE = 3;

/** Daily feeds should have succeeded within this window. Allows for a late scheduled run. */
export const STALE_AFTER_HOURS = 36;
/** A run still marked RUNNING after this long was cut off (usually a function timeout). */
export const STUCK_AFTER_MINUTES = 60;

export type ProbeResult = { feed: HealthFeed; ok: boolean; detail: string; ms: number };

export type CatalogueScan = {
  total: number;
  added: CatalogueDefinition[];
  removed: CatalogueDefinition[];
  error?: string;
};

export type HealthScanResult = {
  at: string;
  probes: ProbeResult[];
  catalogue: CatalogueScan;
};

function failureDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/permission|not authori[sz]ed|access denied|forbidden|403/i.test(message)) return "Arbor refused this read. Check the Anaxi app's permissions in Arbor.";
  if (/401|unauthori[sz]ed|credentials/i.test(message)) return "Arbor rejected the saved credentials.";
  if (/429|throttl|rate/i.test(message)) return "Arbor is throttling requests. Try the scan again in a few minutes.";
  return message.slice(0, 180) || "Arbor did not answer.";
}

async function probe(feed: HealthFeed, run: () => Promise<string>): Promise<ProbeResult> {
  const started = Date.now();
  try {
    const detail = await run();
    return { feed, ok: true, detail, ms: Date.now() - started };
  } catch (error) {
    return { feed, ok: false, detail: failureDetail(error), ms: Date.now() - started };
  }
}

type ProbeClient = Pick<ArborClient,
  "verifyConnection" | "listStudents" | "listStaff" | "listTeachingGroups" | "listAttendanceRecords" |
  "verifyBehaviourAccess" | "verifyAssessmentAccess" | "verifyStudentPhotoAccess" | "inspectStaffAbsenceAccess" |
  "listAllAssessmentDefinitions">;

/**
 * Runs one smallest-possible read per feed, one after another (Arbor throttles
 * hard). Nothing here writes to Arbor or to Anaxi school data. If the
 * connection itself fails, the remaining probes are skipped, since they would
 * all fail for the same reason.
 */
export async function runArborHealthScan(client: ProbeClient, savedCatalogue: Array<{ id: string; label: string }> | undefined, now = () => new Date()): Promise<HealthScanResult> {
  const probes: ProbeResult[] = [];
  const connection = await probe("connection", async () => { await client.verifyConnection(); return "Credentials accepted."; });
  probes.push(connection);
  if (!connection.ok) {
    return { at: now().toISOString(), probes, catalogue: { total: 0, added: [], removed: [], error: "Skipped: the connection check failed." } };
  }

  let sampleStudentIds: string[] = [];
  probes.push(await probe("students", async () => {
    const students = await client.listStudents(PHOTO_SAMPLE_SIZE, 0);
    sampleStudentIds = students.map((student) => student.id);
    return students.length ? "Student records readable." : "Readable, but Arbor returned no students.";
  }));
  probes.push(await probe("staff", async () => {
    const staff = await client.listStaff(1, 0);
    return staff.length ? "Staff records readable." : "Readable, but Arbor returned no staff.";
  }));
  probes.push(await probe("timetable", async () => {
    const groups = await client.listTeachingGroups(1, 0);
    return groups.length ? "Teaching groups readable." : "Readable, but Arbor returned no teaching groups.";
  }));
  probes.push(await probe("attendance", async () => {
    const records = await client.listAttendanceRecords(1, 0);
    return records.length ? "Attendance marks readable." : "Readable, but Arbor returned no attendance marks.";
  }));
  probes.push(await probe("behaviour", async () => {
    const access = await client.verifyBehaviourAccess();
    const empty = Object.entries(access).filter(([, count]) => count === 0).map(([name]) => name);
    return empty.length ? `Readable. No records yet for: ${empty.join(", ")}.` : "Points, detentions, internal exclusions and suspensions readable.";
  }));
  probes.push(await probe("assessments", async () => {
    const marks = await client.verifyAssessmentAccess();
    return marks ? "Assessment marks readable." : "Readable, but Arbor returned no assessment marks.";
  }));
  probes.push(await probe("photos", async () => {
    if (!sampleStudentIds.length) throw new Error("No student was available to test photo access.");
    // A pupil with no photo returns 404, which the photo importer treats as
    // normal. Only a non-404 refusal means access is blocked.
    for (const studentId of sampleStudentIds) {
      try {
        await client.verifyStudentPhotoAccess(studentId);
        return "Photo access granted.";
      } catch (error) {
        if (!/HTTP 404\b/.test(error instanceof Error ? error.message : String(error))) throw error;
      }
    }
    return `Not blocked, but none of the ${sampleStudentIds.length} sampled pupils has a photo, so access could not be confirmed.`;
  }));
  probes.push(await probe("leave", async () => {
    const access = await client.inspectStaffAbsenceAccess();
    return access.fields.length ? "Staff absence readable." : "Readable, but no staff-absence fields were returned.";
  }));

  let catalogue: CatalogueScan;
  try {
    const fresh = toCatalogueDefinitions(await client.listAllAssessmentDefinitions());
    const { added, removed } = diffCatalogue(savedCatalogue, fresh);
    catalogue = { total: fresh.length, added, removed };
  } catch (error) {
    catalogue = { total: 0, added: [], removed: [], error: failureDetail(error) };
  }

  return { at: now().toISOString(), probes, catalogue };
}

// ─── Freshness (computed from sync-run history at render time) ───────────────

export type SyncRunSummary = { status: string; startedAt: Date; finishedAt: Date | null; errorSummary: string | null; recordsCreated: number; recordsUpdated: number };

export type FeedFreshness = {
  state: "ok" | "stale" | "failing" | "stuck" | "never" | "untracked";
  lastSuccessAt: Date | null;
  latest: SyncRunSummary | null;
  message: string;
};

function hoursSince(date: Date, now: Date) {
  return (now.getTime() - date.getTime()) / 3_600_000;
}

export function describeAge(date: Date, now: Date): string {
  const hours = hoursSince(date, now);
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min ago`;
  if (hours < 48) return `${Math.round(hours)} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** Classifies a feed from its latest run and its latest successful run. */
export function feedFreshness(latest: SyncRunSummary | null, lastSuccess: SyncRunSummary | null, now: Date): FeedFreshness {
  const lastSuccessAt = lastSuccess ? lastSuccess.finishedAt ?? lastSuccess.startedAt : null;
  if (!latest) return { state: "never", lastSuccessAt: null, latest: null, message: "No sync has run yet." };
  if (latest.status === "RUNNING" && hoursSince(latest.startedAt, now) * 60 > STUCK_AFTER_MINUTES) {
    return { state: "stuck", lastSuccessAt, latest, message: `The run started ${describeAge(latest.startedAt, now)} never finished. It was probably cut off by a time limit.` };
  }
  if (latest.status === "FAILED") {
    return { state: "failing", lastSuccessAt, latest, message: latest.errorSummary ?? "The latest run failed." };
  }
  if (!lastSuccessAt) return { state: "never", lastSuccessAt: null, latest, message: "No run has completed successfully yet." };
  if (hoursSince(lastSuccessAt, now) > STALE_AFTER_HOURS) {
    return { state: "stale", lastSuccessAt, latest, message: `Last successful sync was ${describeAge(lastSuccessAt, now)}. The scheduled job may not be running.` };
  }
  return { state: "ok", lastSuccessAt, latest, message: `Synced ${describeAge(lastSuccessAt, now)}.` };
}

/** Assessments log progress in the connection config, not in sync runs. */
export function assessmentFreshness(input: { approvedCycles: number; remainingSheets: number; lastImportAt: Date | null; catalogueRefreshedAt: Date | null }, now: Date): FeedFreshness {
  const { approvedCycles, remainingSheets, lastImportAt, catalogueRefreshedAt } = input;
  if (!approvedCycles) {
    return { state: "untracked", lastSuccessAt: catalogueRefreshedAt, latest: null, message: "No cycles approved yet, so nothing imports. Approve cycles under Assessments." };
  }
  if (remainingSheets > 0 && (!lastImportAt || hoursSince(lastImportAt, now) > STALE_AFTER_HOURS)) {
    return { state: "stale", lastSuccessAt: lastImportAt, latest: null, message: `${remainingSheets} approved sheet${remainingSheets === 1 ? " is" : "s are"} waiting, and nothing has imported ${lastImportAt ? `since ${describeAge(lastImportAt, now)}` : "yet"}.` };
  }
  return { state: "ok", lastSuccessAt: lastImportAt, latest: null, message: remainingSheets ? `Importing: ${remainingSheets} approved sheet${remainingSheets === 1 ? "" : "s"} left.` : "All approved sheets imported." };
}
