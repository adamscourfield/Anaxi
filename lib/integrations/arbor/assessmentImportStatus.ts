/**
 * Which approved Arbor assessment definitions still need importing, and why a
 * discovered cycle may not be in the school's Assessments area yet.
 *
 * Previously a definition was marked done after one import attempt even when
 * it wrote nothing (marks not entered in Arbor yet, pupils not matched, no
 * active staff owner). It was then never retried, so the cycle showed in God
 * Mode but never reached the school. Marks entered in Arbor after a successful
 * import were also never picked up.
 */

export type DefinitionImportOutcome = {
  at: string;
  imported: number;
  reviewedMarks: number;
  unlinkedStudents: number;
  unmappedCohorts: number;
  missingOwners: number;
};

/** A definition that wrote nothing is retried, at most once per this window, on schedule. */
export const EMPTY_RETRY_HOURS = 20;
/** A definition that imported marks is re-read this often to pick up marks added later. */
export const REFRESH_AFTER_DAYS = 7;

const HOUR_MS = 3_600_000;

export function readOutcomes(value: unknown): Record<string, DefinitionImportOutcome> {
  if (!value || typeof value !== "object") return {};
  const outcomes: Record<string, DefinitionImportOutcome> = {};
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const outcome = raw as Partial<DefinitionImportOutcome>;
    if (typeof outcome.at !== "string" || typeof outcome.imported !== "number") continue;
    outcomes[id] = {
      at: outcome.at,
      imported: outcome.imported,
      reviewedMarks: outcome.reviewedMarks ?? 0,
      unlinkedStudents: outcome.unlinkedStudents ?? 0,
      unmappedCohorts: outcome.unmappedCohorts ?? 0,
      missingOwners: outcome.missingOwners ?? 0,
    };
  }
  return outcomes;
}

function ageHours(at: string, now: Date) {
  const time = Date.parse(at);
  return Number.isNaN(time) ? Infinity : (now.getTime() - time) / HOUR_MS;
}

/** Imported marks and was read recently enough: nothing to do. */
export function isDefinitionCurrent(outcome: DefinitionImportOutcome | undefined, now: Date): boolean {
  return Boolean(outcome && outcome.imported > 0 && ageHours(outcome.at, now) < REFRESH_AFTER_DAYS * 24);
}

/**
 * Orders the approved definitions that still need work: never attempted first,
 * then due refreshes and empty retries, oldest attempt first. On a scheduled
 * run an empty attempt within EMPTY_RETRY_HOURS is skipped so one sheet with
 * no marks cannot use every nightly call. A manual import retries everything.
 */
export function definitionsToImport<T extends { id: string }>(approved: T[], outcomes: Record<string, DefinitionImportOutcome>, now: Date, manual: boolean): T[] {
  return approved
    .filter((definition) => {
      const outcome = outcomes[definition.id];
      if (isDefinitionCurrent(outcome, now)) return false;
      if (!manual && outcome && outcome.imported === 0 && ageHours(outcome.at, now) < EMPTY_RETRY_HOURS) return false;
      return true;
    })
    .sort((a, b) => {
      const at = outcomes[a.id] ? Date.parse(outcomes[a.id].at) : -Infinity;
      const bt = outcomes[b.id] ? Date.parse(outcomes[b.id].at) : -Infinity;
      return at - bt;
    });
}

export type CycleSchoolStatus =
  | { state: "not-approved"; message: string }
  | { state: "in-school"; message: string }
  | { state: "waiting"; message: string }
  | { state: "empty"; message: string };

/**
 * Explains, for one discovered cycle, whether it has reached the school.
 * `resultCount` is the number of results stored in Anaxi for that cycle.
 */
export function cycleSchoolStatus(input: {
  approved: boolean;
  resultCount: number;
  schoolNames: string[];
  outcomes: Array<DefinitionImportOutcome | undefined>;
}): CycleSchoolStatus {
  const { approved, resultCount, schoolNames, outcomes } = input;
  if (resultCount > 0) {
    const where = schoolNames.length ? ` in ${schoolNames.join(" and ")}` : "";
    return { state: "in-school", message: `${resultCount} result${resultCount === 1 ? "" : "s"}${where}.${approved ? "" : " No longer approved, so it won't update."}` };
  }
  if (!approved) return { state: "not-approved", message: "Not approved, so it won't import. Tick it and save to bring it in." };
  const attempted = outcomes.filter((outcome): outcome is DefinitionImportOutcome => Boolean(outcome));
  if (!attempted.length) return { state: "waiting", message: "Approved and waiting to import. It runs tonight, or press Import to school." };
  const total = (key: keyof Omit<DefinitionImportOutcome, "at">) => attempted.reduce((sum, outcome) => sum + outcome[key], 0);
  if (total("missingOwners") > 0) return { state: "empty", message: "Nothing imported: the school has no active staff account to own the results." };
  if (total("reviewedMarks") === 0) return { state: "empty", message: "Nothing imported: Arbor has no graded marks for this sheet yet. It will be checked again tonight." };
  if (total("unlinkedStudents") > 0 && total("unlinkedStudents") >= total("reviewedMarks") - total("unmappedCohorts")) {
    return { state: "empty", message: `Nothing imported: ${total("unlinkedStudents")} Arbor pupil${total("unlinkedStudents") === 1 ? " is" : "s are"} not linked to a student in Anaxi. Run the people sync, or archive historic pupils for past cohorts.` };
  }
  if (total("unmappedCohorts") > 0) return { state: "empty", message: "Nothing imported: the pupils' year group doesn't match this cycle." };
  return { state: "empty", message: "Nothing imported on the last attempt. It will be checked again tonight." };
}
