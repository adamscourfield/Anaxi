import Link from "next/link";
import styles from "./history.module.css";
import { getSessionUserOrThrow } from "@/lib/auth";
import { hasPermission } from "@/lib/rbac";
import { requireFeature } from "@/lib/guards";
import type { UserRole } from "@/lib/types";
import { prisma } from "@/lib/prisma";
import { getTenantSchoolType } from "@/lib/tenantSchoolType";
import { getSignalDefinitionsForSchoolType } from "@/modules/observations/getSignalsBySchoolType";
import { formatPhaseLabel } from "@/modules/observations/phaseLabel";
import { getTenantSignalLabels } from "@/modules/observations/tenantSignalLabels";
import { formatYearGroup } from "@/modules/observations/yearGroup";
import { pedagogicalSignalTooltip } from "@/modules/observations/signalTooltip";
import { computeObservationHistoryAnalytics } from "@/modules/observations/observationHistoryAnalytics";
import {
  observationFilterDateBounds,
  parseObservationAnalysisPreset,
  resolveObservationAnalysisRangeUnified,
} from "@/modules/observations/observationHistoryAnalysisRange";
import {
  buildObservationHistoryWhere,
  OBSERVATION_HISTORY_PHASE_FILTERS,
  parseObservationHistoryScope,
} from "@/modules/observations/observationHistoryWhere";
import { Avatar } from "@/components/ui/avatar";
import { PageHeader } from "@/components/ui/page-header";
import { HistoryFilters } from "./HistoryFilters";
import { ObservationHistoryAnalysis } from "./ObservationHistoryAnalysis";
import { SignalDotsClient } from "./SignalDotsClient";
import { ClickableRow } from "./ClickableRow";
import { TablePagination } from "@/components/ui/table-pagination";

/* Signal squares: ink strong, grey consistent, amber some, red limited (as on an observation). */
const SIGNAL_DOT_COLOR: Record<string, string> = {
  STRONG:     "bg-[var(--obs-signal-blue-strong)]",
  CONSISTENT: "bg-[var(--obs-signal-blue)]",
  SOME:       "bg-[var(--obs-signal-warn)]",
  LIMITED:    "bg-[var(--obs-signal-critical)]",
};

const PHASE_BADGE: Record<string, string> = {
  INSTRUCTION:
    "border-[var(--phase-instruction-border)] bg-[var(--phase-instruction-bg)] text-[var(--phase-instruction-text)]",
  GUIDED_PRACTICE:
    "border-[var(--phase-guided-border)] bg-[var(--phase-guided-bg)] text-[var(--phase-guided-text)]",
  INDEPENDENT_PRACTICE:
    "border-[var(--phase-independent-border)] bg-[var(--phase-independent-bg)] text-[var(--phase-independent-text)]",
  UNKNOWN: "border-[var(--phase-unknown-border)] bg-[var(--phase-unknown-bg)] text-[var(--phase-unknown-text)]",
  THRESHOLD:
    "border-[var(--phase-instruction-border)] bg-[var(--phase-instruction-bg)] text-[var(--phase-instruction-text)]",
  TRANSITION_START:
    "border-[var(--phase-instruction-border)] bg-[var(--phase-instruction-bg)] text-[var(--phase-instruction-text)]",
  BOOKS: "border-[var(--phase-unknown-border)] bg-[var(--phase-unknown-bg)] text-[var(--phase-unknown-text)]",
};

/* ── Pagination constants ─────────────────────────────────────────────── */
const PAGE_SIZE = 10;

function formatLongDate(date: Date | string): string {
  return new Date(date).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/London" });
}

export default async function ObservationHistoryPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getSessionUserOrThrow();
  await requireFeature(user.tenantId, "OBSERVATIONS");
  const resolvedSearchParams = (await searchParams) ?? {};

  const teacherId = String(resolvedSearchParams.teacherId || "");
  const subject = String(resolvedSearchParams.subject || "").trim();
  const yearGroup = String(resolvedSearchParams.yearGroup || "").trim();
  const observerId = String(resolvedSearchParams.observerId || "");
  const from = String(resolvedSearchParams.from || "");
  const to = String(resolvedSearchParams.to || "");
  const phaseRaw = String(resolvedSearchParams.phase || "").trim();
  const phaseFilter = OBSERVATION_HISTORY_PHASE_FILTERS.has(phaseRaw) ? phaseRaw : "";
  const signalKeyRaw = String(resolvedSearchParams.signalKey || "").trim();
  const schoolType = await getTenantSchoolType(user.tenantId);
  const tenantSignalDefs = getSignalDefinitionsForSchoolType(schoolType);
  const validSignalKeys = new Set(tenantSignalDefs.map((s) => s.key));
  const signalKeyFilter = (validSignalKeys as Set<string>).has(signalKeyRaw) ? signalKeyRaw : "";
  const page = Math.max(1, Number(resolvedSearchParams.page || "1"));
  const windowDays = Number(resolvedSearchParams.window || "");
  const useWindow = Number.isFinite(windowDays) && windowDays > 0 && !from && !to;
  const windowStart = useWindow ? new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000) : null;
  const analysisPresetRaw = String(resolvedSearchParams.analysis || "").trim();
  const analysisPreset = parseObservationAnalysisPreset(analysisPresetRaw) ?? "academic_year";
  const coachingCoachIdRaw = String(resolvedSearchParams.coachingCoach || "").trim();
  const coachingCoacheeIdRaw = String(resolvedSearchParams.coachingCoachee || "").trim();
  const isClassroomStaff = user.role === "TEACHER" || user.role === "SUPPORT";
  const scope = isClassroomStaff ? parseObservationHistoryScope(String(resolvedSearchParams.scope || "")) : "";

  const [teachers, observers, hodMemberships, coachAssignments, tenantSignalLabels] = await Promise.all([
    (prisma as any).user.findMany({ where: { tenantId: user.tenantId, isActive: true }, orderBy: { fullName: "asc" } }),
    (prisma as any).user.findMany({ where: { tenantId: user.tenantId, isActive: true, role: { in: ["LEADER", "SLT", "ADMIN"] } }, orderBy: { fullName: "asc" } }),
    (prisma as any).departmentMembership.findMany({ where: { userId: user.id, isHeadOfDepartment: true } }),
    (prisma as any).coachAssignment.findMany({ where: { coachUserId: user.id } }),
    getTenantSignalLabels(user.tenantId),
  ]);

  const hodDepartmentIds = (hodMemberships as any[]).map((m: any) => m.departmentId);
  const coacheeUserIds = (coachAssignments as any[]).map((a: any) => a.coacheeUserId);

  const hodDeptMemberships = hodDepartmentIds.length > 0
    ? await (prisma as any).departmentMembership.findMany({
        where: { tenantId: user.tenantId, departmentId: { in: hodDepartmentIds } },
        select: { userId: true },
      })
    : [];

  const hodVisibleUserIds = new Set((hodDeptMemberships as any[]).map((m: any) => m.userId));
  const coachVisibleUserIds = new Set(coacheeUserIds);

  const { where, allowedTeacherIds } = buildObservationHistoryWhere({
    tenantId: user.tenantId,
    userRole: user.role,
    userId: user.id,
    teacherId,
    subject,
    yearGroup,
    observerId,
    from,
    to,
    phaseFilter,
    signalKeyFilter,
    useWindow,
    windowStart,
    hodVisibleUserIds,
    coacheeUserIds,
    scope,
  });

  const visibleTeachers = allowedTeacherIds
    ? (teachers as any[]).filter((t: any) => (allowedTeacherIds as Set<string>).has(t.id))
    : (teachers as any[]);

  const scopedFilterWhere: any = { tenantId: user.tenantId };
  if (isClassroomStaff) scopedFilterWhere.OR = [{ observedTeacherId: user.id }, { observerId: user.id }];
  else if (allowedTeacherIds) scopedFilterWhere.OR = [{ observedTeacherId: { in: Array.from(allowedTeacherIds) } }, { observerId: user.id }];

  const showPairMatrix = (user.role !== "TEACHER" && user.role !== "SUPPORT");
  const canCreate = hasPermission(user.role, "observe:create");

  const [totalCount, observations, distinctSubjects, obsRowsForAnalysis, tenantCoachAssignments] =
    await Promise.all([
      (prisma as any).observation.count({ where }),
      (prisma as any).observation.findMany({
        where,
        include: { observedTeacher: true, observer: true, signals: true },
        orderBy: { observedAt: "desc" },
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
      }),
      (prisma as any).observation.findMany({
        where: scopedFilterWhere,
        distinct: ["subject"],
        select: { subject: true },
        orderBy: { subject: "asc" },
      }),
      (prisma as any).observation.findMany({
        where,
        select: { id: true, observerId: true, observedTeacherId: true, observedAt: true },
      }),
      showPairMatrix && (user.role === "ADMIN" || user.role === "SLT" || user.role === "SUPER_ADMIN")
        ? (prisma as any).coachAssignment.findMany({
            where: { tenantId: user.tenantId },
            include: {
              coach: { select: { fullName: true } },
              coachee: { select: { fullName: true } },
            },
          })
        : Promise.resolve([]),
    ]);

  const observerIds = [
    ...new Set((obsRowsForAnalysis as { observerId: string }[]).map((o) => o.observerId)),
  ];
  const observerUsers =
    observerIds.length === 0
      ? []
      : await (prisma as any).user.findMany({
          where: { id: { in: observerIds } },
          select: { id: true, role: true },
        });
  const roleByObserver = new Map(
    (observerUsers as { id: string; role: UserRole }[]).map((u) => [u.id, u.role]),
  );

  const analyticsObs = (
    obsRowsForAnalysis as { id: string; observerId: string; observedTeacherId: string; observedAt: Date }[]
  ).map((o) => ({
    id: o.id,
    observedTeacherId: o.observedTeacherId,
    observerId: o.observerId,
    observedAt: o.observedAt,
    observerRole: roleByObserver.get(o.observerId) ?? ("TEACHER" as UserRole),
  }));

  let coachAssignmentsForAnalytics: {
    coachUserId: string;
    coacheeUserId: string;
    coachName: string;
    coacheeName: string;
  }[] = [];
  if (user.role === "ADMIN" || user.role === "SLT" || user.role === "SUPER_ADMIN") {
    coachAssignmentsForAnalytics = (tenantCoachAssignments as any[]).map((a: any) => ({
      coachUserId: a.coachUserId,
      coacheeUserId: a.coacheeUserId,
      coachName: a.coach.fullName,
      coacheeName: a.coachee.fullName,
    }));
  } else if (showPairMatrix) {
    coachAssignmentsForAnalytics = (coachAssignments as any[]).map((a: any) => ({
      coachUserId: a.coachUserId,
      coacheeUserId: a.coacheeUserId,
      coachName: user.fullName,
      coacheeName:
        (teachers as any[]).find((t: any) => t.id === a.coacheeUserId)?.fullName ?? "Coachee",
    }));
  }

  const allowedPairCoachIds = new Set(coachAssignmentsForAnalytics.map((a) => a.coachUserId));
  const allowedPairCoacheeIds = new Set(coachAssignmentsForAnalytics.map((a) => a.coacheeUserId));
  const coachingCoachId = allowedPairCoachIds.has(coachingCoachIdRaw) ? coachingCoachIdRaw : "";
  const coachingCoacheeId = allowedPairCoacheeIds.has(coachingCoacheeIdRaw) ? coachingCoacheeIdRaw : "";

  const coachOptionsMap = new Map<string, string>();
  const coacheeOptionsMap = new Map<string, string>();
  for (const a of coachAssignmentsForAnalytics) {
    coachOptionsMap.set(a.coachUserId, a.coachName);
    coacheeOptionsMap.set(a.coacheeUserId, a.coacheeName);
  }
  const coachingCoachFilterOptions = [...coachOptionsMap.entries()]
    .map(([id, fullName]) => ({ id, fullName }))
    .sort((x, y) => x.fullName.localeCompare(y.fullName));
  const coachingCoacheeFilterOptions = [...coacheeOptionsMap.entries()]
    .map(([id, fullName]) => ({ id, fullName }))
    .sort((x, y) => x.fullName.localeCompare(y.fullName));

  let coachAssignmentsForPairTable = coachAssignmentsForAnalytics;
  if (coachingCoachId) {
    coachAssignmentsForPairTable = coachAssignmentsForPairTable.filter((a) => a.coachUserId === coachingCoachId);
  }
  if (coachingCoacheeId) {
    coachAssignmentsForPairTable = coachAssignmentsForPairTable.filter((a) => a.coacheeUserId === coachingCoacheeId);
  }

  const analysisRange = resolveObservationAnalysisRangeUnified({
    analysisPreset,
    from,
    to,
    useWindow,
    windowStart,
  });
  const filterDateBounds = observationFilterDateBounds({ from, to, useWindow, windowStart });
  const analyticsRange =
    analysisRange.emptyIntersection && filterDateBounds
      ? { start: filterDateBounds.start, end: filterDateBounds.end }
      : { start: analysisRange.start, end: analysisRange.end };

  const historyAnalytics = computeObservationHistoryAnalytics({
    observations: analyticsObs,
    range: analyticsRange,
    coachAssignments: coachAssignmentsForPairTable,
    showCoachingSection: showPairMatrix,
  });

  const obsList = observations as any[];
  const totalPages = Math.max(1, Math.ceil((totalCount as number) / PAGE_SIZE));
  const hasFilters =
    !!teacherId ||
    !!subject ||
    !!yearGroup ||
    !!observerId ||
    !!from ||
    !!to ||
    !!phaseFilter ||
    !!signalKeyFilter ||
    useWindow ||
    analysisPreset !== "academic_year" ||
    !!coachingCoachId ||
    !!coachingCoacheeId;

  const signalFilterOptions = [...tenantSignalDefs]
    .sort((a, b) => a.order - b.order)
    .map((s) => ({
      key: s.key,
      label: tenantSignalLabels[s.key]?.displayName ?? s.displayNameDefault,
    }));

  /* Build URL for a specific page, preserving current filters */
  function pageUrl(p: number): string {
    const params = new URLSearchParams();
    if (teacherId) params.set("teacherId", teacherId);
    if (observerId) params.set("observerId", observerId);
    if (subject) params.set("subject", subject);
    if (yearGroup) params.set("yearGroup", yearGroup);
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (phaseFilter) params.set("phase", phaseFilter);
    if (signalKeyFilter) params.set("signalKey", signalKeyFilter);
    if (scope) params.set("scope", scope);
    if (useWindow) params.set("window", String(windowDays));
    if (analysisPreset !== "academic_year") params.set("analysis", analysisPreset);
    if (coachingCoachId) params.set("coachingCoach", coachingCoachId);
    if (coachingCoacheeId) params.set("coachingCoachee", coachingCoacheeId);
    if (p > 1) params.set("page", String(p));
    const qs = params.toString();
    return `/observe/history${qs ? `?${qs}` : ""}`;
  }

  const historyFilterQuery = new URLSearchParams();
  if (teacherId) historyFilterQuery.set("teacherId", teacherId);
  if (observerId) historyFilterQuery.set("observerId", observerId);
  if (subject) historyFilterQuery.set("subject", subject);
  if (yearGroup) historyFilterQuery.set("yearGroup", yearGroup);
  if (from) historyFilterQuery.set("from", from);
  if (to) historyFilterQuery.set("to", to);
  if (phaseFilter) historyFilterQuery.set("phase", phaseFilter);
  if (signalKeyFilter) historyFilterQuery.set("signalKey", signalKeyFilter);
  if (scope) historyFilterQuery.set("scope", scope);
  if (useWindow) historyFilterQuery.set("window", String(windowDays));
  if (analysisPreset !== "academic_year") historyFilterQuery.set("analysis", analysisPreset);
  if (coachingCoachId) historyFilterQuery.set("coachingCoach", coachingCoachId);
  if (coachingCoacheeId) historyFilterQuery.set("coachingCoachee", coachingCoacheeId);
  const historyFilterQueryString = historyFilterQuery.toString();

  // Preserve the current filters/page so "Back" from an observation returns to the same view.
  const detailBackFrom = encodeURIComponent(pageUrl(page));

  return (
    <div className={`${styles.page} obs-history-scope`}>
      {/* ── Header ──────────────────────────────────────────────────────── */}
      <PageHeader variant="ledger" className={styles.header}
        title={user.role === "TEACHER" || user.role === "SUPPORT" ? "Your observations" : "Observation history"}
        subtitle={isClassroomStaff ? "Observations of your lessons, and the ones you've recorded." : "Every observation you can see. Filter by teacher, dates, part of the lesson or signal."}
        actions={
          canCreate ? (
            <Link
              href="/observe/new"
              className="inline-flex h-10 items-center gap-2 rounded-[10px] bg-[#1c1c1e] px-5 text-[14px] font-medium text-white calm-transition hover:bg-[#333335]"
            >
              New observation
            </Link>
          ) : undefined
        }
      />

      {isClassroomStaff ? (
        <nav className={styles.scope} aria-label="Which observations">
          {([["", "All"], ["of", "Of your lessons"], ["by", "Recorded by you"]] as const).map(([value, label]) => {
            const params = new URLSearchParams(historyFilterQueryString);
            params.delete("page");
            if (value) params.set("scope", value);
            else params.delete("scope");
            const qs = params.toString();
            return (
              <Link key={label} href={`/observe/history${qs ? `?${qs}` : ""}`} aria-current={scope === value ? "page" : undefined}>
                {label}
              </Link>
            );
          })}
        </nav>
      ) : null}

      <nav className={styles.sectionNav} aria-label="Observation history sections"><a href="#observation-analysis">Overview</a>{showPairMatrix ? <a href="#coaching-coverage">Coaching coverage</a> : null}<a href="#observation-records">Observation records <span>{Number(totalCount).toLocaleString("en-GB")}</span></a></nav>

      <ObservationHistoryAnalysis
        rangeLabel={analysisRange.label}
        analysisPreset={analysisPreset}
        emptyIntersection={analysisRange.emptyIntersection}
        chartFellBackToTableDates={analysisRange.emptyIntersection && !!filterDateBounds}
        historyFilterQueryString={historyFilterQueryString}
        roleCounts={historyAnalytics.roleCounts}
        pairWeekly={historyAnalytics.pairWeekly}
        timelineWeeks={historyAnalytics.timelineWeeks}
        showCoachingSection={showPairMatrix}
        coachingCoachFilterOptions={coachingCoachFilterOptions}
        coachingCoacheeFilterOptions={coachingCoacheeFilterOptions}
        coachingCoachId={coachingCoachId}
        coachingCoacheeId={coachingCoacheeId}
      />

      <section id="observation-records" className="obs-history-results scroll-mt-4" aria-labelledby="observation-records-title">
      <div className="obs-history-results-header">
        <div><h2 id="observation-records-title">Observation records</h2><p>{Number(totalCount).toLocaleString("en-GB")} {Number(totalCount) === 1 ? "observation" : "observations"}{hasFilters ? " matching your filters" : " recorded"}</p></div>
        <span>Filter the list below</span>
      </div>
      {/* ── Filters ─────────────────────────────────────────────────────── */}
      <HistoryFilters
        teachers={visibleTeachers.map((t: any) => ({ id: t.id, fullName: t.fullName }))}
        observers={(observers as any[]).map((o: any) => ({ id: o.id, fullName: o.fullName }))}
        subjects={(distinctSubjects as { subject: string }[]).map((r) => r.subject)}
        signalOptions={signalFilterOptions}
        defaults={{ teacherId, observerId, subject, from, to, signalKey: signalKeyFilter }}
        preservedWindowDays={useWindow ? windowDays : null}
        preservedAnalysisPreset={analysisPreset}
        preservedCoachingCoachId={coachingCoachId}
        preservedCoachingCoacheeId={coachingCoacheeId}
        preservedScope={scope || undefined}
        showTeacherFilters={(user.role !== "TEACHER" && user.role !== "SUPPORT")}
        hasFilters={hasFilters}
      />

      {/* ── Results ─────────────────────────────────────────────────────── */}
      {obsList.length === 0 ? (
        <div className="obs-history-elevated-card flex flex-col items-center justify-center border border-dashed border-[color-mix(in_srgb,var(--outline-variant)_55%,transparent)] py-16">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-md bg-accent/10">
            <svg className="h-6 w-6 text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
              <circle cx="11" cy="11" r="6.5" /><path d="m16.5 16.5 3 3" strokeLinecap="round" />
            </svg>
          </div>
          <p className="text-[0.875rem] font-semibold text-text">No observations match</p>
          <p className="mt-1 text-[0.8125rem] text-muted">Clear a filter or widen the dates.</p>
        </div>
      ) : (
        <div className="obs-history-table-shell table-shell">
          {/* Desktop table (≥ md) */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="table-head-row text-left">
                  <th className="px-5 py-3.5">Teacher</th>
                  <th className="px-4 py-3.5">Observer</th>
                  <th className="px-4 py-3.5">Department and year</th>
                  <th className="px-4 py-3.5">Date</th>
                  <th className="px-4 py-3.5">Part of lesson</th>
                  <th className="px-4 py-3.5">Signals</th>
                </tr>
              </thead>
              <tbody>
                {obsList.map((obs: any) => {
                  const signalValues = (obs.signals as any[]).filter((s: any) => s.valueKey);
                  const phase = obs.phase as string;
                  const phaseBadge = PHASE_BADGE[phase] ?? PHASE_BADGE.UNKNOWN;

                  return (
                    <ClickableRow key={obs.id} href={`/observe/${obs.id}?from=${detailBackFrom}`} className="group table-row calm-transition cursor-pointer">
                      {/* Teacher */}
                      <td className="px-5 py-4">
                        <div className="flex items-center gap-3 min-w-0">
                          <Avatar name={obs.observedTeacher?.fullName ?? "?"} userId={obs.observedTeacherId} size="sm" />
                          <span className="truncate font-semibold text-text group-hover:text-accent calm-transition">
                            {obs.observedTeacherId === user.id ? "You" : obs.observedTeacher?.fullName ?? "—"}
                          </span>
                        </div>
                      </td>

                      {/* Observer */}
                      <td className="px-4 py-4 text-muted">
                        {obs.observerId === user.id ? "You" : obs.observer?.fullName ?? "—"}
                      </td>

                      {/* Subject / Year */}
                      <td className="px-4 py-4">
                        <div className="font-semibold text-text">{obs.subject}</div>
                        <div className="text-[0.75rem] text-muted">{formatYearGroup(obs.yearGroup)}{obs.classCode ? `, ${obs.classCode}` : ""}</div>
                      </td>

                      {/* Date */}
                      <td className="px-4 py-4 tabular-nums text-muted whitespace-nowrap">
                        {formatLongDate(obs.observedAt)}
                      </td>

                      {/* Phase */}
                      <td className="px-4 py-4">
                        <span className={`inline-flex items-center rounded-sm border px-2 py-0.5 text-[0.75rem] font-medium ${phaseBadge}`}>
                          {formatPhaseLabel(phase)}
                        </span>
                      </td>

                      {/* Pedagogical Signals */}
                      <td className="max-w-[200px] px-4 py-4">
                        <SignalDotsClient
                          signals={signalValues.map((s: any) => ({
                            colorClass: SIGNAL_DOT_COLOR[s.valueKey] ?? "bg-border",
                            tooltip: pedagogicalSignalTooltip(s.signalKey, s.valueKey),
                          }))}
                        />
                      </td>
                    </ClickableRow>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile card list (< md) */}
          <div className="md:hidden divide-y divide-border/20">
            {obsList.map((obs: any) => {
              const signalValues = (obs.signals as any[]).filter((s: any) => s.valueKey);
              const phase = obs.phase as string;
              const phaseBadge = PHASE_BADGE[phase] ?? PHASE_BADGE.UNKNOWN;

              return (
                <Link
                  key={obs.id}
                  href={`/observe/${obs.id}?from=${detailBackFrom}`}
                  className="group block px-4 py-3.5 calm-transition hover:bg-accent/[0.04]"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2.5">
                        <Avatar name={obs.observedTeacher?.fullName ?? "?"} userId={obs.observedTeacherId} size="sm" />
                        <span className="truncate text-[0.875rem] font-semibold text-text">
                          {obs.observedTeacherId === user.id ? "You" : obs.observedTeacher?.fullName ?? "—"}
                        </span>
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.8125rem] text-muted">
                        <span>{obs.subject} · {formatYearGroup(obs.yearGroup)}</span>
                        <span className="tabular-nums">{formatLongDate(obs.observedAt)}</span>
                        {obs.observer?.fullName && (
                          <span>by {obs.observerId === user.id ? "you" : obs.observer.fullName}</span>
                        )}
                      </div>
                    </div>
                    <svg className="mt-1 h-4 w-4 shrink-0 text-border calm-transition group-hover:text-accent" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M9 18l6-6-6-6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className={`inline-flex items-center rounded-sm border px-2 py-0.5 text-[0.75rem] font-medium ${phaseBadge}`}>
                      {formatPhaseLabel(phase)}
                    </span>
                    {signalValues.length > 0 && (
                      <div className="flex flex-wrap items-center gap-0.5">
                        {signalValues.map((s: any, i: number) => (
                          <span
                            key={i}
                            className={`inline-block h-2.5 w-2.5 shrink-0 rounded-sm ${SIGNAL_DOT_COLOR[s.valueKey] ?? "bg-border"}`}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                </Link>
              );
            })}
          </div>

          {/* ── Pagination ───────────────────────────────────────────────── */}
          <TablePagination
            page={page}
            totalPages={totalPages}
            totalItems={totalCount as number}
            pageSize={PAGE_SIZE}
            itemLabel="results"
            pageHrefBase={pageUrl(1)}
          />
        </div>
      )}
      </section>
    </div>
  );
}
