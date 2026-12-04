import { NextResponse } from "next/server";
import { arborConnectionWhere } from "@/lib/integrations/arbor/connectionScope";
import { requireSuperAdminUser } from "@/lib/admin";
import { assertCronAuthorized } from "@/lib/cronAuth";
import { assertCsrfFromForm } from "@/lib/csrf";
import { decryptCredentials } from "@/lib/integrationSecrets";
import { arborAssessmentFamily, arborAssessmentLabel, arborHistoricYearGroup, arborYearGroupAtAssessment, mapArborAssessment, mapArborAssessmentForYearGroup, type ArborAssessmentMapping } from "@/lib/integrations/arbor/assessmentPolicy";
import { ArborClient, arborAssessmentMarkValue, type ArborAssessmentMark, type ArborQualificationResult } from "@/lib/integrations/arbor/client";
import { definitionsToImport, isDefinitionCurrent, readOutcomes, type DefinitionImportOutcome } from "@/lib/integrations/arbor/assessmentImportStatus";
import type { ArborCredentials } from "@/lib/integrations/arbor/types";
import { normalizeGrade } from "@/modules/assessments/gradeNormalizer";
import { PLATFORM_TENANT_ID } from "@/lib/constants";
import { prisma } from "@/lib/prisma";

// A superintendent-requested import may include many reviewed subjects. Keep
// the work in one deliberate action, while limiting concurrent Arbor reads so
// the MIS is not overwhelmed.
export const maxDuration = 300;

type PreparedDefinition = { id: string; label: string; assessmentDate?: string | null; periodHint?: string | null; yearGroups?: string[]; source?: "PROGRESS_MARK" | "BATCH_TARGET" | "BATCH" };
type HistoricFamilyProgress = { chunk?: number; markPage?: number; complete?: boolean };
type AssessmentSyncState = { definitions?: PreparedDefinition[]; historicalDefinitions?: PreparedDefinition[]; historicYearCursor?: number; historicFamilyCursor?: number; historicFamilyProgress?: Record<string, HistoricFamilyProgress>; historicComplete?: boolean; historicDiscoveryVersion?: number; historicImportVersion?: number; historicImportCursor?: number; historicImportedDefinitionIds?: string[]; historicImportOutcomes?: Record<string, DefinitionImportOutcome>; cursor?: number; markPage?: number; inspected?: number; matchedMarks?: number; importedMarks?: number; policyVersion?: number };
const ASSESSMENT_POLICY_VERSION = 3;
// Keep the scheduled discovery aligned with the operator-triggered scan.
// Dated marks are reclassified in v15 before they can be reviewed or approved.
const HISTORIC_DISCOVERY_VERSION = 15;
// v6 reads marks from Arbor's exact target measurement periods. A shared
// StudentProgressAssessmentMark definition can span several subjects, so an
// assessment ID alone is never sufficient to select marks for an import.
// Version 9 imports a reviewed definition into the already approved cycle,
// rather than attempting to infer its period again from a generic mark label.
// v10: per-definition outcomes; empty imports are retried, not marked done.
const HISTORIC_IMPORT_VERSION = 10;
const MARK_PAGES_PER_RUN = 24;
// A small combined group is paged to completion before moving on, so every
// subject in the group is retained without serially scanning the full P8 list.
const DEFINITIONS_PER_QUERY = 10;
const MANUAL_IMPORT_CONCURRENCY = 3;
const HISTORIC_FAMILY_ORDER = ["GCSE", "A_LEVEL", "Y10_PERCENTAGE", "KS3_PERCENTAGE"] as const;
const HISTORIC_ACADEMIC_YEARS = [
  { label: "2025/2026", from: "2025-09-01", before: "2026-09-01" },
  { label: "2024/2025", from: "2024-09-01", before: "2025-09-01" },
  { label: "2026/2027", from: "2026-09-01", before: "2027-09-01" },
] as const;

function pauseForArbor(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 500));
}

function definitionsForFamily(definitions: PreparedDefinition[], family: (typeof HISTORIC_FAMILY_ORDER)[number]): PreparedDefinition[] {
  return definitions
    .filter((definition) => arborAssessmentFamily(definition.label) === family)
    .sort((a, b) => a.label.localeCompare(b.label));
}

async function ensureAssessment(db: any, tenantId: string, createdByUserId: string, definition: PreparedDefinition, mapping: ArborAssessmentMapping) {
  const startYear = Number(mapping.academicYear.slice(0, 4));
  const assessmentDate = definition.assessmentDate ? new Date(definition.assessmentDate) : null;
  const dateTaken = assessmentDate && !Number.isNaN(assessmentDate.getTime()) ? assessmentDate : null;
  // Assessment points must be dated at the historic assessment, never at the
  // import. Teacher impact uses this date to avoid crediting current teachers
  // with a previous academic year's results.
  const assessedAt = dateTaken ?? fallbackAssessmentDate(mapping);
  const cycle = await db.assessmentCycle.upsert({
    where: { tenantId_dataSource_externalId: { tenantId, dataSource: "ARBOR", externalId: mapping.cycleExternalId } },
    create: { tenantId, label: mapping.cycleLabel, cohortLabel: mapping.cohortLabel, qualificationType: mapping.qualificationType, academicYear: mapping.academicYear, startDate: new Date(`${startYear}-09-01T00:00:00.000Z`), endDate: new Date(`${startYear + 1}-08-31T23:59:59.999Z`), isActive: true, externalId: mapping.cycleExternalId, dataSource: "ARBOR" },
    // Preserve a super admin's local cycle name while Arbor keeps the cohort
    // and qualification metadata current.
    update: { cohortLabel: mapping.cohortLabel, qualificationType: mapping.qualificationType, academicYear: mapping.academicYear },
  });
  const point = await db.assessmentPoint.upsert({
    where: { tenantId_dataSource_externalId: { tenantId, dataSource: "ARBOR", externalId: mapping.pointExternalId } },
    create: { tenantId, cycleId: cycle.id, label: mapping.pointLabel, ordinal: mapping.pointOrdinal, pointType: mapping.pointType, resultStatus: "PUBLISHED", sourceType: "arbor", isFinalPoint: mapping.isFinalPoint, dateTaken, assessedAt, externalId: mapping.pointExternalId, dataSource: "ARBOR" },
    // Keep a super admin's Anaxi result-point label (for example, "End of
    // Year") while Arbor continues to update its ordering and type metadata.
    update: { ordinal: mapping.pointOrdinal, pointType: mapping.pointType, isFinalPoint: mapping.isFinalPoint, ...(dateTaken ? { dateTaken, assessedAt } : {}) },
  });
  // One Arbor definition can carry marks from more than one term. The Anaxi
  // assessment identity therefore includes its mapped term point.
  const assessmentExternalId = `ARBOR:assessment:${definition.id}:${mapping.pointExternalId}`;
  return db.assessment.upsert({
    where: { tenantId_dataSource_externalId: { tenantId, dataSource: "ARBOR", externalId: assessmentExternalId } },
    create: { tenantId, pointId: point.id, subject: subjectFromLabel(definition.label), yearGroup: mapping.yearGroups.join(", "), title: definition.label, gradeFormat: mapping.gradeFormat, uploadStatus: "VALIDATED", createdByUserId, externalId: assessmentExternalId, dataSource: "ARBOR" },
    update: { pointId: point.id, subject: subjectFromLabel(definition.label), yearGroup: mapping.yearGroups.join(", "), title: definition.label, gradeFormat: mapping.gradeFormat, uploadStatus: "VALIDATED" },
  });
}

function fallbackAssessmentDate(mapping: ArborAssessmentMapping): Date {
  const startYear = Number(mapping.academicYear.slice(0, 4));
  if (mapping.pointLabel === "Autumn") return new Date(Date.UTC(startYear, 11, 15));
  if (mapping.pointLabel === "Spring") return new Date(Date.UTC(startYear + 1, 2, 31));
  if (mapping.pointLabel === "Summer") return new Date(Date.UTC(startYear + 1, 6, 15));
  return new Date(Date.UTC(startYear + 1, 7, 31));
}

function subjectFromLabel(label: string): string {
  return label.replace(/^.*?\bP8\s*:\s*/i, "").replace(/^\s*A[- ]?Level\s*/i, "").replace(/^.*?%\s*(?:KS\s*3|Y\s*10|Year\s*10)\s*/i, "").replace(/\s+(Autumn|Spring)\s+Term\s*\d+.*$/i, "").trim() || label;
}

function markValue(mark: Parameters<typeof arborAssessmentMarkValue>[0]): string | null { return arborAssessmentMarkValue(mark); }

function assessmentYearRange(academicYear: string): { from: string; before: string } | undefined {
  const match = academicYear.match(/^(20\d{2})\/(20\d{2})$/);
  return match ? { from: `${match[1]}-09-01`, before: `${match[2]}-09-01` } : undefined;
}

function normalisedQualificationSubject(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/\bfurther\s+maths?\b/g, "further mathematics")
    .replace(/\bmaths\b/g, "mathematics")
    .replace(/\b(?:p8|a[-\s]?level|gce|gcse|qualification|assessment|summer|spring|autumn|final|actual|results?|exam\s*board|ks\s*\d|year\s*\d+|y\s*\d+|level\s*\d+(?:\s*\/\s*\d+)?)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function progressMarkMatchesDefinition(mark: ArborAssessmentMark, definitionLabel: string): boolean {
  const expected = normalisedQualificationSubject(definitionLabel);
  if (!expected || expected.length < 3) return false;
  return [
    mark.displayName,
    mark.assessment?.assessmentName,
    mark.assessment?.assessmentShortName,
    mark.assessment?.displayName,
  ]
    .map(normalisedQualificationSubject)
    .some((candidate) => candidate === expected || candidate.includes(expected));
}

function qualificationResultMatchesDefinition(result: ArborQualificationResult, definitionLabel: string): boolean {
  const expected = normalisedQualificationSubject(definitionLabel);
  if (!expected || expected.length < 3) return false;
  return [result.qualificationAward?.shortTitle, result.qualificationAward?.title]
    .map(normalisedQualificationSubject)
    .filter(Boolean)
    .some((candidate) => candidate === expected || candidate.includes(expected));
}

function qualificationResultAsMark(
  result: ArborQualificationResult,
  definition: PreparedDefinition,
  assessment: NonNullable<ArborAssessmentMark["assessment"]>,
): ArborAssessmentMark | null {
  if (!result.student) return null;
  return {
    id: `qualification-result:${result.id}`,
    student: result.student,
    assessmentDate: result.resultDate ?? definition.assessmentDate ?? null,
    displayName: definition.periodHint ?? null,
    valueFields: {
      ...(result.numericDisplayValue ? { resultValue: result.numericDisplayValue } : {}),
      ...(result.numericValue === null ? {} : { numericValue: result.numericValue }),
    },
    grade: null,
    assessment,
  };
}

function latestVerifiedMarks(marks: ArborAssessmentMark[]): ArborAssessmentMark[] {
  const byStudent = new Map<string, ArborAssessmentMark>();
  for (const mark of marks) {
    if (!markValue(mark)) continue;
    const existing = byStudent.get(mark.student.id);
    if (!existing || (mark.assessmentDate ?? "") > (existing.assessmentDate ?? "")) byStudent.set(mark.student.id, mark);
  }
  return [...byStudent.values()];
}

/**
 * Imports one reviewed Arbor batch definition from its exact Arbor target
 * roster, or from matched final qualification outcomes where applicable.
 */
async function importReviewedHistoricDefinition(args: {
  db: any;
  integration: any;
  config: Record<string, unknown>;
  state: AssessmentSyncState;
  approvedCycleKeys: Set<string>;
  definition: PreparedDefinition;
}) {
  const { db, integration, config, state, approvedCycleKeys, definition } = args;
  const secondaryTenantIds = integration.schools
    .filter((school: { tenant: { tenantSettings: { schoolType: string } | null } }) => school.tenant.tenantSettings?.schoolType === "SECONDARY")
    .map((school: { tenantId: string }) => school.tenantId);
  const client = new ArborClient(decryptCredentials<ArborCredentials>(integration.credentialsCiphertext));
  const [students, owners, targets] = await Promise.all([
    db.student.findMany({ where: { tenantId: { in: secondaryTenantIds }, externalId: { not: null } }, select: { id: true, tenantId: true, externalId: true, yearGroup: true, status: true } }),
    db.user.findMany({ where: { tenantId: { in: secondaryTenantIds }, isActive: true }, select: { id: true, tenantId: true }, orderBy: { id: "asc" } }),
    client.listProgressAssessmentBatchTargets([definition.id]),
  ]);
  const studentByExternalId = new Map<string, { id: string; tenantId: string; externalId: string; yearGroup: string | null; status: string }>(students.map((student: { id: string; tenantId: string; externalId: string; yearGroup: string | null; status: string }) => [student.externalId, student]));
  const ownerByTenantId = new Map<string, string>();
  for (const owner of owners) if (!ownerByTenantId.has(owner.tenantId)) ownerByTenantId.set(owner.tenantId, owner.id);

  const definitionMapping = mapArborAssessment(definition.label, definition.assessmentDate, definition.periodHint);
  if (!definitionMapping) return { imported: 0, reviewedMarks: 0, targets: targets.length, progressMarks: 0, qualificationMarks: 0, unlinkedStudents: 0, unmappedCohorts: 0, unapprovedCycles: 0, missingOwners: 0 };
  const batchAssessment = targets.find((target) => target.progressAssessmentBatch?.assessment)?.progressAssessmentBatch?.assessment;
  const assessment = batchAssessment ?? { id: definition.id, displayName: definition.label, assessmentName: definition.label, assessmentShortName: null };
  const targetRosterIds = new Set(targets.flatMap((target) => (target.allStudents.length ? target.allStudents : target.students).map((student) => student.id)));
  const targetMarks = targets.flatMap((target) => [
    ...target.studentProgressAssessmentMarks,
    ...target.measurementPeriodMarks,
  ]);
  const progressMarks = batchAssessment
    ? await client.listAssessmentMarksForDefinitionInRange(batchAssessment.id, assessmentYearRange(definitionMapping.academicYear))
    : [];
  const definitionYearGroups = definition.yearGroups?.length ? definition.yearGroups : definitionMapping.yearGroups;
  const usesQualificationResults = (definitionMapping.family === "GCSE" || (definitionMapping.family === "A_LEVEL" && definitionYearGroups.includes("Y13")))
    && (definitionMapping.pointLabel === "Summer" || definitionMapping.pointLabel === "Final");
  const qualificationMarks = usesQualificationResults
    ? (await client.listQualificationResultsInRange(assessmentYearRange(definitionMapping.academicYear)))
      .filter((result) => qualificationResultMatchesDefinition(result, definition.label))
      .map((result) => qualificationResultAsMark(result, definition, assessment))
      .filter((mark): mark is ArborAssessmentMark => Boolean(mark))
    : [];
  const sourceMarks = qualificationMarks.length
    ? qualificationMarks
    : [
      ...targetMarks,
      // A batch target is the only trusted roster. Some Arbor tenants store
      // the result value in the shared progress stream, so accept it only
      // when its own label names this exact subject as well.
      ...progressMarks.filter((mark) => targetRosterIds.has(mark.student.id) && progressMarkMatchesDefinition(mark, definition.label)),
    ];
  const verifiedMarks = latestVerifiedMarks(sourceMarks);

  let imported = 0;
  let unlinkedStudents = 0;
  let unmappedCohorts = 0;
  let unapprovedCycles = 0;
  let missingOwners = 0;
  const touchedAssessments = new Map<string, string>();
  for (const mark of verifiedMarks) {
    const value = markValue(mark)!;
    // The review selected this dated definition and the mark has already
    // passed the exact subject-label guard above. Generic Arbor marks often
    // omit their term in `displayName`, so never reclassify them here.
    const baseMapping = definitionMapping;
    const student = studentByExternalId.get(mark.student.id);
    const historicYearGroup = student?.status === "ACTIVE"
      ? arborYearGroupAtAssessment(student.yearGroup, baseMapping.academicYear)
      : arborHistoricYearGroup(mark.student.displayAcademicLevel?.displayName, student?.status === "ARCHIVED" ? student.yearGroup : null, mark.student.leavingDate, baseMapping.academicYear, baseMapping.family);
    const mapping = mapArborAssessmentForYearGroup(baseMapping, historicYearGroup);
    if (!student) {
      unlinkedStudents++;
      continue;
    }
    if (!mapping) {
      unmappedCohorts++;
      continue;
    }
    if (!approvedCycleKeys.has(mapping.cycleExternalId)) {
      unapprovedCycles++;
      continue;
    }
    if (!ownerByTenantId.has(student.tenantId)) {
      missingOwners++;
      continue;
    }
    const anaxiAssessment = await ensureAssessment(db, student.tenantId, ownerByTenantId.get(student.tenantId)!, definition, mapping);
    const normalizedScore = normalizeGrade(value, mapping.gradeFormat);
    const key = { tenantId_assessmentId_studentId: { tenantId: student.tenantId, assessmentId: anaxiAssessment.id, studentId: student.id } };
    const existingResult = await db.assessmentResult.findUnique({ where: key, select: { id: true, isManuallyOverridden: true } });
    const arborValues = { arborRawValue: value, arborNormalizedScore: normalizedScore, arborNormalisedGrade: value, arborSyncedAt: new Date() };
    if (existingResult?.isManuallyOverridden) {
      await db.assessmentResult.update({ where: { id: existingResult.id }, data: arborValues });
    } else {
      await db.assessmentResult.upsert({
        where: key,
        create: { tenantId: student.tenantId, assessmentId: anaxiAssessment.id, studentId: student.id, rawValue: value, normalizedScore, normalisedGrade: value, status: "PRESENT", isValid: normalizedScore !== null, dataSource: "ARBOR", ...arborValues },
        update: { rawValue: value, normalizedScore, normalisedGrade: value, status: "PRESENT", isValid: normalizedScore !== null, dataSource: "ARBOR", ...arborValues },
      });
    }
    touchedAssessments.set(anaxiAssessment.id, student.tenantId);
    imported++;
  }
  // Attainment lists use these counters for fast summaries. Keep them in step
  // with the Arbor upserts so imported grades are visible immediately.
  await Promise.all([...touchedAssessments].map(async ([assessmentId, tenantId]) => {
    const entryCount = await db.assessmentResult.count({ where: { assessmentId, tenantId } });
    await db.assessment.update({
      where: { id: assessmentId },
      data: { entryCount, matchedStudentCount: entryCount, uploadStatus: "VALIDATED" },
    });
  }));
  return { imported, reviewedMarks: verifiedMarks.length, targets: targets.length, progressMarks: progressMarks.length, qualificationMarks: qualificationMarks.length, unlinkedStudents, unmappedCohorts, unapprovedCycles, missingOwners };
}

function addHistoricDefinition(target: Map<string, PreparedDefinition>, definition: PreparedDefinition, mapping: ArborAssessmentMapping, student: { id: string; displayAcademicLevel: { displayName: string } | null; leavingDate: string | null }, archivedYearGroup?: string | null) {
  const inferredYearGroup = arborHistoricYearGroup(student.displayAcademicLevel?.displayName, archivedYearGroup, student.leavingDate, mapping.academicYear, mapping.family);
  const cycle = inferredYearGroup ? mapArborAssessmentForYearGroup(mapping, inferredYearGroup) : null;
  if (!cycle || !inferredYearGroup) return;
  const key = `${definition.id}:${cycle.cycleExternalId}`;
  const existing = target.get(key);
  target.set(key, {
    ...definition,
    yearGroups: [...new Set([...(existing?.yearGroups ?? []), inferredYearGroup])],
  });
}

/** Imports one paced page from an explicitly approved Arbor assessment definition. */
export async function POST(req: Request) {
  const cronDenied = assertCronAuthorized(req);
  const manualImport = Boolean(cronDenied);
  // "Import to school" on one cycle in God Mode: approve it if needed and
  // import every reviewed sheet for that cycle now, even ones tried before.
  let importCycleKey: string | null = null;
  let actorId: string | null = null;
  if (manualImport) {
    const actor = await requireSuperAdminUser();
    actorId = actor.id;
    const form = await req.formData();
    try {
      await assertCsrfFromForm(form);
    } catch {
      return NextResponse.json({ error: "Invalid CSRF token" }, { status: 403 });
    }
    const requestedCycle = form.get("importCycleKey");
    importCycleKey = typeof requestedCycle === "string" && requestedCycle ? requestedCycle : null;
    if (form.get("runNow") !== "1" && !importCycleKey) return cronDenied!;
  }
  const manualResult = (params: Record<string, string>) => {
    const url = new URL("/god/integrations/arbor", req.url);
    const connectionId = new URL(req.url).searchParams.get("connectionId");
    if (connectionId) url.searchParams.set("connectionId", connectionId);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (importCycleKey) url.hash = "assessments";
    return NextResponse.redirect(url, 303);
  };
  const db = prisma as any;
  const integration = await db.sharedIntegration.findFirst({ where: arborConnectionWhere(req), include: { schools: { where: { enabled: true }, include: { tenant: { include: { tenantSettings: true } } } } } });
  if (!integration?.credentialsCiphertext || integration.status !== "CONNECTED") {
    return manualImport
      ? manualResult({ assessmentImport: "not-connected" })
      : NextResponse.json({ skipped: "not connected" });
  }

  const config = integration.config && typeof integration.config === "object" ? integration.config as Record<string, unknown> : {};
  const savedState = config.assessmentSync && typeof config.assessmentSync === "object" ? config.assessmentSync as AssessmentSyncState : {};
  // A completed zero-result legacy scan should not permanently block the
  // deterministic definition-by-definition discovery introduced afterwards.
  const hasHistoricDefinitions = Array.isArray(savedState.historicalDefinitions) && savedState.historicalDefinitions.length > 0;
  const state: AssessmentSyncState = (savedState.historicComplete && !hasHistoricDefinitions) || savedState.historicDiscoveryVersion !== HISTORIC_DISCOVERY_VERSION
    ? { ...savedState, historicYearCursor: 0, historicFamilyCursor: 0, historicFamilyProgress: {}, historicComplete: false }
    : savedState;
  // Assessment outcomes are high-impact data. Discovery may continue, but no
  // results are written until a super admin has reviewed and approved each
  // proposed Anaxi cycle individually.
  const approvedCycleKeys = new Set(
    Array.isArray(config.assessmentApprovedCycleKeys)
      ? config.assessmentApprovedCycleKeys.filter((value): value is string => typeof value === "string")
      : [],
  );
  // Cycle keys each reviewed definition belongs to (same mapping as the review list).
  const cycleKeysForDefinition = (definition: PreparedDefinition): string[] => {
    const mapping = mapArborAssessment(definition.label, definition.assessmentDate, definition.periodHint);
    if (!mapping) return [];
    return (definition.yearGroups?.length ? definition.yearGroups : mapping.yearGroups)
      .map((yearGroup) => mapArborAssessmentForYearGroup(mapping, yearGroup)?.cycleExternalId)
      .filter((key): key is string => Boolean(key));
  };
  if (importCycleKey) {
    const excluded = new Set(Array.isArray(config.assessmentExcludedCycleKeys) ? config.assessmentExcludedCycleKeys : []);
    const known = Array.isArray(savedState.historicalDefinitions) ? savedState.historicalDefinitions : [];
    if (excluded.has(importCycleKey) || !known.some((definition) => cycleKeysForDefinition(definition).includes(importCycleKey!))) {
      return manualResult({ assessmentImport: "unavailable" });
    }
    if (!approvedCycleKeys.has(importCycleKey)) {
      // Importing a cycle is an explicit approval of it. Record it, keep the
      // local config in step so the import's own save does not undo it.
      approvedCycleKeys.add(importCycleKey);
      config.assessmentApprovedCycleKeys = [...approvedCycleKeys];
      config.assessmentImportApproved = true;
      config.assessmentApprovalUpdatedAt = new Date().toISOString();
      await db.sharedIntegration.update({ where: { id: integration.id }, data: { config } });
      await db.auditLog.create({
        data: {
          tenantId: PLATFORM_TENANT_ID,
          actorUserId: actorId,
          action: "integration.arbor.assessment_cycles_approved",
          targetType: "SharedIntegration",
          targetId: integration.id,
          afterJson: { approvedCycleKeys: [...approvedCycleKeys], via: "import-cycle", cycleKey: importCycleKey },
        },
      });
    }
  }
  // God Mode v18 discovers historic assessments from Arbor's parent batch
  // rosters. The legacy cron reader uses generic progress marks and would
  // overwrite those accurate review candidates with incomplete cohorts.
  // Keep the verified batch-roster state intact until this cron is migrated.
  if (!approvedCycleKeys.size && typeof savedState.historicDiscoveryVersion === "number" && savedState.historicDiscoveryVersion >= 18) {
    return NextResponse.json({ skipped: "historic batch-roster discovery is managed in God Mode" });
  }
  if (!approvedCycleKeys.size) {
    // While imports are paused, use the scheduled calls to discover dated
    // historic cycles in small pages. This makes prior years reviewable before
    // anyone approves the first live import.
    if (state.historicComplete) return NextResponse.json({ skipped: "awaiting assessment cycle approval" });
    try {
      const definitions = Array.isArray(state.definitions)
        ? state.definitions.filter((item): item is PreparedDefinition => typeof item?.id === "string" && typeof item?.label === "string" && Boolean(arborAssessmentFamily(item.label)))
        : [];
      let historicYearCursor = typeof state.historicYearCursor === "number" && state.historicYearCursor >= 0 ? state.historicYearCursor : 0;
      let historicFamilyCursor = typeof state.historicFamilyCursor === "number" && state.historicFamilyCursor >= 0 ? state.historicFamilyCursor : 0;
      let historicFamilyProgress: Record<string, HistoricFamilyProgress> = state.historicFamilyProgress && typeof state.historicFamilyProgress === "object"
        ? { ...state.historicFamilyProgress }
        : {};
      const client = new ArborClient(decryptCredentials<ArborCredentials>(integration.credentialsCiphertext));
      const archivedStudents = await db.student.findMany({
        where: { tenantId: { in: integration.schools.map((school: { tenantId: string }) => school.tenantId) }, externalId: { not: null }, status: "ARCHIVED" },
        select: { externalId: true, yearGroup: true },
      });
      const archivedYearGroupByExternalId = new Map<string, string | null>(archivedStudents.map((student: { externalId: string | null; yearGroup: string | null }) => [student.externalId!, student.yearGroup]));
      const known = Array.isArray(state.historicalDefinitions) ? state.historicalDefinitions : [];
      const historicalDefinitions = new Map<string, PreparedDefinition>();
      for (const item of known) {
        const mapping = mapArborAssessment(item.label, item.assessmentDate, item.periodHint);
        if (!mapping) continue;
        for (const yearGroup of item.yearGroups ?? []) {
          const cycle = mapArborAssessmentForYearGroup(mapping, yearGroup);
          if (cycle) historicalDefinitions.set(`${item.id}:${cycle.cycleExternalId}`, item);
        }
      }
      for (let inspected = 0; inspected < MARK_PAGES_PER_RUN && historicYearCursor < HISTORIC_ACADEMIC_YEARS.length; inspected++) {
        if (HISTORIC_FAMILY_ORDER.every((family) => historicFamilyProgress[family]?.complete)) {
          historicYearCursor++;
          historicFamilyCursor = 0;
          historicFamilyProgress = {};
          continue;
        }
        const academicYear = HISTORIC_ACADEMIC_YEARS[historicYearCursor];
        const family = HISTORIC_FAMILY_ORDER[historicFamilyCursor % HISTORIC_FAMILY_ORDER.length];
        historicFamilyCursor = (historicFamilyCursor + 1) % HISTORIC_FAMILY_ORDER.length;
        const progress = historicFamilyProgress[family] ?? {};
        if (progress.complete) continue;
        const familyDefinitions = definitionsForFamily(definitions, family);
        const chunks = Array.from({ length: Math.ceil(familyDefinitions.length / DEFINITIONS_PER_QUERY) }, (_, index) => familyDefinitions.slice(index * DEFINITIONS_PER_QUERY, (index + 1) * DEFINITIONS_PER_QUERY));
        const chunk = progress.chunk ?? 0;
        const markPage = progress.markPage ?? 0;
        if (!chunks[chunk]?.length) {
          historicFamilyProgress[family] = { ...progress, complete: true };
          continue;
        }
        if (inspected > 0) await pauseForArbor();
        const marks = await client.listAssessmentMarks(500, markPage, chunks[chunk].map((definition) => definition.id), academicYear);
        for (const mark of marks) {
          if (!mark.assessment) continue;
          const label = arborAssessmentLabel(mark.assessment);
          const mapping = mapArborAssessment(label, mark.assessmentDate, mark.displayName);
          if (mapping) addHistoricDefinition(historicalDefinitions, { id: mark.assessment.id, label, assessmentDate: mark.assessmentDate, periodHint: mark.displayName }, mapping, mark.student, archivedYearGroupByExternalId.get(mark.student.id));
        }
        if (marks.length < 500) {
          const nextChunk = chunk + 1;
          historicFamilyProgress[family] = nextChunk >= chunks.length
            ? { chunk: nextChunk, markPage: 0, complete: true }
            : { chunk: nextChunk, markPage: 0 };
        } else {
          historicFamilyProgress[family] = { chunk, markPage: markPage + 1 };
        }
      }
      if (historicYearCursor < HISTORIC_ACADEMIC_YEARS.length && HISTORIC_FAMILY_ORDER.every((family) => historicFamilyProgress[family]?.complete)) {
        historicYearCursor++;
        historicFamilyCursor = 0;
        historicFamilyProgress = {};
      }
      const historicComplete = historicYearCursor >= HISTORIC_ACADEMIC_YEARS.length;
      await db.sharedIntegration.update({ where: { id: integration.id }, data: { config: { ...config, assessmentSync: { ...state, historicalDefinitions: [...historicalDefinitions.values()], historicYearCursor, historicFamilyCursor, historicFamilyProgress, historicComplete, historicDiscoveryVersion: HISTORIC_DISCOVERY_VERSION } } } });
      return NextResponse.json({ discovered: historicalDefinitions.size, year: historicYearCursor, family: historicFamilyCursor, complete: historicComplete });
    } catch (error) {
      return NextResponse.json({ skipped: "historic assessment discovery paused", error: error instanceof Error ? error.message.slice(0, 180) : "Arbor did not complete historic discovery." }, { status: 503 });
    }
  }
  const reviewedDefinitions = Array.isArray(state.historicalDefinitions)
    ? state.historicalDefinitions.filter((item): item is PreparedDefinition => typeof item?.id === "string" && typeof item?.label === "string" && item.source === "BATCH")
    : [];
  // v23 discovery stores the exact Arbor batch that was reviewed. Use it for
  // every approved historical import so the live Attainment module receives
  // the same subject-specific marks, never the old broad mark feed.
  if (reviewedDefinitions.length && (state.historicDiscoveryVersion ?? 0) >= 23) {
    const approvedDefinitions = [...new Map(reviewedDefinitions.filter((definition) => {
      const mapping = mapArborAssessment(definition.label, definition.assessmentDate, definition.periodHint);
      return Boolean(mapping && (definition.yearGroups ?? mapping.yearGroups).some((yearGroup) => {
        const cycle = mapArborAssessmentForYearGroup(mapping, yearGroup);
        return cycle && approvedCycleKeys.has(cycle.cycleExternalId);
      }));
    }).map((definition) => [definition.id, definition] as const)).values()];
    if (!approvedDefinitions.length) {
      return manualImport
        ? manualResult({ assessmentImport: "unavailable" })
        : NextResponse.json({ skipped: "no reviewed definitions for the approved cycles" });
    }
    // Per-definition outcomes replace the old "imported once" list. A sheet
    // counts as done only when it wrote marks, and is re-read weekly; a sheet
    // that wrote nothing is retried. Older connections only have the legacy
    // id list, which recorded attempts rather than results, so those sheets
    // are re-read once (the upserts are idempotent).
    const now = new Date();
    const outcomes = state.historicImportVersion === HISTORIC_IMPORT_VERSION ? readOutcomes(state.historicImportOutcomes) : {};
    const pendingDefinitions = importCycleKey
      ? approvedDefinitions.filter((definition) => cycleKeysForDefinition(definition).includes(importCycleKey!))
      : definitionsToImport(approvedDefinitions, outcomes, now, manualImport);
    if (!pendingDefinitions.length) {
      return manualImport
        ? manualResult({ assessmentImport: "complete", assessmentImportRemaining: "0" })
        : NextResponse.json({ imported: 0, complete: true });
    }
    try {
      const batch = manualImport ? pendingDefinitions : pendingDefinitions.slice(0, 1);
      let imported = 0;
      let reviewedMarks = 0;
      let targets = 0;
      let progressMarks = 0;
      let qualificationMarks = 0;
      let unlinkedStudents = 0;
      let unmappedCohorts = 0;
      let unapprovedCycles = 0;
      let missingOwners = 0;
      let lastLabel = batch[0].label;
      const nextOutcomes = { ...outcomes };
      for (let offset = 0; offset < batch.length; offset += MANUAL_IMPORT_CONCURRENCY) {
        const group = batch.slice(offset, offset + MANUAL_IMPORT_CONCURRENCY);
        const results = await Promise.all(group.map((definition) => importReviewedHistoricDefinition({ db, integration, config, state, approvedCycleKeys, definition })));
        for (let index = 0; index < results.length; index++) {
          const result = results[index];
          imported += result.imported;
          reviewedMarks += result.reviewedMarks;
          targets += result.targets;
          progressMarks += result.progressMarks;
          qualificationMarks += result.qualificationMarks;
          unlinkedStudents += result.unlinkedStudents;
          unmappedCohorts += result.unmappedCohorts;
          unapprovedCycles += result.unapprovedCycles;
          missingOwners += result.missingOwners;
          lastLabel = group[index].label;
          nextOutcomes[group[index].id] = {
            at: new Date().toISOString(),
            imported: result.imported,
            reviewedMarks: result.reviewedMarks,
            unlinkedStudents: result.unlinkedStudents,
            unmappedCohorts: result.unmappedCohorts,
            missingOwners: result.missingOwners,
          };
        }
        if (offset + MANUAL_IMPORT_CONCURRENCY < batch.length) await pauseForArbor();
      }
      // Drop outcomes for sheets that are no longer approved so the record stays bounded.
      const approvedIds = new Set(approvedDefinitions.map((definition) => definition.id));
      for (const id of Object.keys(nextOutcomes)) if (!approvedIds.has(id)) delete nextOutcomes[id];
      const doneIds = approvedDefinitions.filter((definition) => isDefinitionCurrent(nextOutcomes[definition.id], new Date())).map((definition) => definition.id);
      const remaining = Math.max(0, approvedDefinitions.length - doneIds.length);
      await db.sharedIntegration.update({ where: { id: integration.id }, data: { config: { ...config, assessmentSync: { ...state, historicImportVersion: HISTORIC_IMPORT_VERSION, historicImportCursor: doneIds.length % approvedDefinitions.length, historicImportedDefinitionIds: doneIds, historicImportOutcomes: nextOutcomes, importedMarks: (typeof state.importedMarks === "number" ? state.importedMarks : 0) + imported, lastInspected: { label: lastLabel, reviewedMarks, imported, targets, progressMarks, qualificationMarks, unlinkedStudents, unmappedCohorts, unapprovedCycles, missingOwners, at: new Date().toISOString() } } } } });
      return manualImport
        ? manualResult({ assessmentImport: "success", assessmentImported: String(imported), assessmentImportSheets: String(batch.length), assessmentImportRemaining: String(remaining), ...(importCycleKey ? { assessmentImportCycle: importCycleKey } : {}) })
        : NextResponse.json({ imported, reviewedMarks, targets, definitions: batch.map((definition) => definition.label), remaining });
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 300) : "Reviewed assessment import failed.";
      await db.sharedIntegration.update({ where: { id: integration.id }, data: { lastSyncStatus: "PARTIAL", lastSyncError: message } });
      return manualImport
        ? manualResult({ assessmentImport: "failed", assessmentImportError: message })
        : NextResponse.json({ error: message }, { status: 503 });
    }
  }
  const queuedDefinitions = Array.isArray(state.definitions) ? state.definitions.filter((item): item is PreparedDefinition => typeof item?.id === "string" && typeof item?.label === "string") : [];
  // Replace the earlier broad discovery queue with the agreed Secondary-only policy.
  const definitions = state.policyVersion === ASSESSMENT_POLICY_VERSION ? queuedDefinitions : queuedDefinitions.filter((definition) => arborAssessmentFamily(definition.label));
  if (!definitions.length) return NextResponse.json({ skipped: "assessment catalogue has not been prepared" });

  const cursor = state.policyVersion === ASSESSMENT_POLICY_VERSION && typeof state.cursor === "number" && state.cursor >= 0 ? state.cursor % definitions.length : 0;
  const markPage = state.policyVersion === ASSESSMENT_POLICY_VERSION && typeof state.markPage === "number" && state.markPage >= 0 ? state.markPage : 0;
  const definition = definitions[cursor];
  if (!arborAssessmentFamily(definition.label)) {
    await db.sharedIntegration.update({ where: { id: integration.id }, data: { config: { ...config, assessmentSync: { ...state, policyVersion: ASSESSMENT_POLICY_VERSION, definitions, cursor: (cursor + 1) % definitions.length, markPage: 0 } } } });
    return NextResponse.json({ skipped: definition.label });
  }

  try {
    const secondaryTenantIds = integration.schools.filter((school: { tenant: { tenantSettings: { schoolType: string } | null } }) => school.tenant.tenantSettings?.schoolType === "SECONDARY").map((school: { tenantId: string }) => school.tenantId);
    const [students, owners, marks] = await Promise.all([
      // Archived pupils remain eligible for historic attainment imports, but are
      // excluded from day-to-day school views by their Student status.
      db.student.findMany({ where: { tenantId: { in: secondaryTenantIds }, externalId: { not: null } }, select: { id: true, tenantId: true, externalId: true, yearGroup: true } }),
      db.user.findMany({ where: { tenantId: { in: secondaryTenantIds }, isActive: true }, select: { id: true, tenantId: true }, orderBy: { id: "asc" } }),
      new ArborClient(decryptCredentials<ArborCredentials>(integration.credentialsCiphertext)).listAssessmentMarks(100, markPage, [definition.id]),
    ]);
    const studentByExternalId = new Map<string, { id: string; tenantId: string; externalId: string; yearGroup: string | null }>(students.map((student: { id: string; tenantId: string; externalId: string; yearGroup: string | null }) => [student.externalId, student]));
    const ownerByTenantId = new Map<string, string>(); for (const owner of owners) if (!ownerByTenantId.has(owner.tenantId)) ownerByTenantId.set(owner.tenantId, owner.id);
    let imported = 0;
    for (const mark of marks) {
      const baseMapping = mapArborAssessment(arborAssessmentLabel(mark.assessment ?? { displayName: definition.label, assessmentName: definition.label, assessmentShortName: null }), mark.assessmentDate, mark.displayName);
      if (!baseMapping) continue;
      let student = studentByExternalId.get(mark.student.id);
      // A former pupil can have a legitimate historic result but no current Arbor
      // academic level. Keep a minimal archived record so their results remain
      // attributable without returning them to operational student lists.
      if (!student && !mark.student.displayAcademicLevel && secondaryTenantIds.length === 1) {
        const ownerId = ownerByTenantId.get(secondaryTenantIds[0]);
        const firstName = mark.student.preferredFirstName?.trim() || mark.student.legalFirstName?.trim();
        const lastName = mark.student.preferredLastName?.trim() || mark.student.legalLastName?.trim();
        const fullName = [firstName, lastName].filter(Boolean).join(" ");
        if (ownerId && fullName) {
          const historicYearGroup = baseMapping.family === "GCSE" ? "Y11" : arborYearGroupAtAssessment(null, baseMapping.academicYear);
          const archivedStudent = await db.student.upsert({
            where: { tenantId_dataSource_externalId: { tenantId: secondaryTenantIds[0], dataSource: "ARBOR", externalId: mark.student.id } },
            create: { tenantId: secondaryTenantIds[0], fullName, yearGroup: historicYearGroup, status: "ARCHIVED", externalId: mark.student.id, dataSource: "ARBOR" },
            update: {},
            select: { id: true, tenantId: true, externalId: true, yearGroup: true },
          });
          student = archivedStudent;
          studentByExternalId.set(mark.student.id, archivedStudent);
        }
      }
      const value = markValue(mark);
      const historicYearGroup = arborYearGroupAtAssessment(mark.student.displayAcademicLevel?.displayName, baseMapping.academicYear)
        ?? (baseMapping.family === "GCSE" ? "Y11" : student?.yearGroup ?? null);
      const mapping = mapArborAssessmentForYearGroup(baseMapping, historicYearGroup);
      if (!student || !value || !mapping || !approvedCycleKeys.has(mapping.cycleExternalId) || !ownerByTenantId.has(student.tenantId)) continue;
      const assessment = await ensureAssessment(db, student.tenantId, ownerByTenantId.get(student.tenantId)!, definition, mapping);
      const normalizedScore = normalizeGrade(value, mapping.gradeFormat);
      const key = { tenantId_assessmentId_studentId: { tenantId: student.tenantId, assessmentId: assessment.id, studentId: student.id } };
      const existingResult = await db.assessmentResult.findUnique({ where: key, select: { id: true, isManuallyOverridden: true } });
      const arborValues = { arborRawValue: value, arborNormalizedScore: normalizedScore, arborNormalisedGrade: value, arborSyncedAt: new Date() };
      if (existingResult?.isManuallyOverridden) {
        // Keep the latest MIS value for comparison, but never overwrite an
        // explicitly recorded Anaxi correction without a human decision.
        await db.assessmentResult.update({ where: { id: existingResult.id }, data: arborValues });
      } else {
        await db.assessmentResult.upsert({
          where: key,
          create: { tenantId: student.tenantId, assessmentId: assessment.id, studentId: student.id, rawValue: value, normalizedScore, normalisedGrade: value, status: "PRESENT", isValid: normalizedScore !== null, dataSource: "ARBOR", ...arborValues },
          update: { rawValue: value, normalizedScore, normalisedGrade: value, status: "PRESENT", isValid: normalizedScore !== null, dataSource: "ARBOR", ...arborValues },
        });
      }
      imported++;
    }
    const nextPage = marks.length === 100 ? markPage + 1 : 0;
    const nextCursor = marks.length === 100 ? cursor : (cursor + 1) % definitions.length;
    await db.sharedIntegration.update({ where: { id: integration.id }, data: { config: { ...config, assessmentSync: { ...state, policyVersion: ASSESSMENT_POLICY_VERSION, definitions, cursor: nextCursor, markPage: nextPage, inspected: (typeof state.inspected === "number" ? state.inspected : 0) + (marks.length === 100 ? 0 : 1), matchedMarks: (typeof state.matchedMarks === "number" ? state.matchedMarks : 0) + marks.length, importedMarks: (typeof state.importedMarks === "number" ? state.importedMarks : 0) + imported, lastInspected: { label: definition.label, marks: marks.length, imported, at: new Date().toISOString() } } } } });
    return NextResponse.json({ inspected: definition.label, page: markPage, marks: marks.length, imported });
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : "Assessment import failed.";
    await db.sharedIntegration.update({ where: { id: integration.id }, data: { lastSyncStatus: "PARTIAL", lastSyncError: message } });
    return NextResponse.json({ error: message }, { status: 503 });
  }
}
