import { arborAcademicUnitSubject } from "./academicUnitSubject";
import { runArborGraphqlQuery } from "./graphqlClient";
import { arborPersonName } from "./personName";
import type { ArborCredentials } from "./types";

/**
 * Today's dated lessons, read live from Arbor for "who is teaching now".
 *
 * Arbor's dated lesson entity is `Session` (academicUnit → sessions, per Arbor's
 * domain-model docs; see types.ts). Unlike a weekly `TimetableSlot`, a session is
 * a real occurrence on a real date, so Week A/B, bell times and timetable changes
 * are already resolved by Arbor.
 *
 * The exact field names on `Session` have not yet been confirmed against a live
 * school, so the query is planned from Arbor's own schema at runtime rather than
 * hard-coded: a field is only requested when introspection shows it exists. If the
 * schema lacks what the card needs, planning fails with a message naming what was
 * missing, and the God Mode probe (/api/god/integrations/arbor/preview/lessons)
 * shows the real field list so the candidates below can be corrected.
 */

export type ArborLesson = {
  id: string;
  /** London wall-clock time, "YYYY-MM-DDTHH:MM". */
  start: string;
  end: string;
  className: string;
  subject: string;
  room: string | null;
  staff: Array<{ id: string; fullName: string }>;
};

export type IntrospectedField = { name: string; typeName: string | null; kind: string; isList: boolean };
export type IntrospectedType = { name: string; fields: IntrospectedField[] };
export type LessonSchema = {
  rootArgs: string[] | null;
  types: Record<string, IntrospectedType | null>;
  /** Lookups Arbor refused, by type name, for the God Mode probe. */
  errors?: Record<string, string>;
};

type LocationPlan =
  /** Plain-text room fields on the session itself (Arbor: locationDisplayName, locationText). */
  | { kind: "text"; fields: string[] }
  | { kind: "object"; field: string; via: string | null; nameField: string };
type StaffPlan =
  /**
   * The session's own staff list. `generic` means Arbor types it as a base
   * entity (id, entityType, displayName only), so names come from displayName
   * and non-Staff entries are dropped by entityType.
   */
  | { kind: "session"; field: string; generic: boolean; via: string | null }
  /** Staff allocated to the weekly timetable slot behind the session. */
  | { kind: "slot"; slotField: string; listField: string }
  | { kind: "unit"; unitField: string };

export type LessonQueryPlan = {
  root: string;
  dateArgs: { after: string; before: string };
  paged: boolean;
  startField: string;
  endField: string;
  titleField: string | null;
  unitField: string | null;
  unitSubject: boolean;
  location: LocationPlan | null;
  staff: StaffPlan;
  /** True when Arbor refused a schema lookup while planning, so the plan may be missing optional fields (e.g. rooms). */
  partial?: boolean;
};

export const LESSON_ROOT = "Session";
const PERSON_FIELDS = "id legalFirstName legalLastName preferredFirstName preferredLastName";
const START_CANDIDATES = ["startDatetime", "startDateTime"];
const END_CANDIDATES = ["endDatetime", "endDateTime"];
const TITLE_CANDIDATES = ["sessionName", "displayName", "title"];
const LOCATION_TEXT_CANDIDATES = ["locationDisplayName", "locationText"];
const LOCATION_CANDIDATES = ["location", "room", "locations", "rooms", "sessionLocations"];
const STAFF_CANDIDATES = ["staff", "sessionStaff", "staffMembers", "teachers", "timetabledStaff"];
const UNIT_STAFF_CANDIDATES = ["timetabledStaffByDateRange", "staff"];
const NAME_CANDIDATES = ["roomName", "shortName", "displayName", "name", "code"];

/** Type names Arbor might use for the objects a session points at. */
export const LESSON_RELATED_TYPES = [LESSON_ROOT, "AcademicUnit", "Room", "Location", "SessionStaff", "SessionLocation", "TimetableSlot", "TimetableSlotLocation", "TimetableSlotStaff", "TimetablePeriod", "AttendanceRegister"];

const field = (type: IntrospectedType | null | undefined, name: string) => type?.fields.find((f) => f.name === name) ?? null;
const firstField = (type: IntrospectedType | null | undefined, names: string[]) => names.map((n) => field(type, n)).find(Boolean) ?? null;
const isScalar = (f: IntrospectedField | null) => Boolean(f && f.kind !== "OBJECT" && f.kind !== "UNION" && f.kind !== "INTERFACE");
const scalarName = (type: IntrospectedType | null | undefined) => NAME_CANDIDATES.find((n) => isScalar(field(type, n))) ?? null;

/** Chooses which Session fields to request. Throws with the reason when the schema can't support the card. */
export function planLessonQuery(schema: LessonSchema): LessonQueryPlan {
  const session = schema.types[LESSON_ROOT];
  if (!session || !schema.rootArgs) {
    const reason = schema.errors?.[LESSON_ROOT] ?? schema.errors?.__schema;
    throw new Error(`Arbor does not expose ${LESSON_ROOT} to this connection${reason ? ` (${reason})` : ""}.`);
  }
  const args = new Set(schema.rootArgs);
  if (!args.has("startDatetime_after") || !args.has("startDatetime_before")) {
    throw new Error(`Arbor ${LESSON_ROOT} cannot be filtered by date (args: ${schema.rootArgs.join(", ") || "none"}).`);
  }
  const start = firstField(session, START_CANDIDATES);
  const end = firstField(session, END_CANDIDATES);
  if (!start || !end) throw new Error(`Arbor ${LESSON_ROOT} has no start/end datetime fields.`);

  const unit = field(session, "academicUnit");
  const unitType = unit?.typeName ? schema.types[unit.typeName] : null;

  let location: LocationPlan | null = null;
  const textFields = LOCATION_TEXT_CANDIDATES.filter((n) => isScalar(field(session, n)));
  if (textFields.length) location = { kind: "text", fields: textFields };
  else {
    const locationField = firstField(session, LOCATION_CANDIDATES);
    const target = locationField?.typeName ? schema.types[locationField.typeName] : null;
    const direct = scalarName(target);
    if (locationField && direct) location = { kind: "object", field: locationField.name, via: null, nameField: direct };
    else if (locationField && target) {
      const room = firstField(target, ["room", "location"]);
      const roomName = room?.typeName ? scalarName(schema.types[room.typeName]) : null;
      if (room && roomName) location = { kind: "object", field: locationField.name, via: room.name, nameField: roomName };
    }
  }

  let staff: StaffPlan | null = null;
  const staffField = firstField(session, STAFF_CANDIDATES);
  if (staffField?.typeName === "Staff") staff = { kind: "session", field: staffField.name, generic: false, via: null };
  else if (staffField?.typeName && field(schema.types[staffField.typeName], "staff")) staff = { kind: "session", field: staffField.name, generic: false, via: "staff" };
  else if (staffField?.typeName) staff = { kind: "session", field: staffField.name, generic: true, via: null };
  if (!staff) {
    const slot = field(session, "timetableSlot");
    const slotType = slot?.typeName ? schema.types[slot.typeName] : null;
    const list = field(slotType, "timetableSlotStaff");
    if (slot && list?.typeName && field(schema.types[list.typeName], "staff")) staff = { kind: "slot", slotField: slot.name, listField: list.name };
  }
  if (!staff && unit) {
    const unitStaff = firstField(unitType, UNIT_STAFF_CANDIDATES);
    if (unitStaff) staff = { kind: "unit", unitField: unitStaff.name };
  }
  if (!staff) throw new Error(`Arbor ${LESSON_ROOT} has no staff relation (fields: ${session.fields.map((f) => f.name).join(", ")}).`);

  return {
    root: LESSON_ROOT,
    dateArgs: { after: "startDatetime_after", before: "startDatetime_before" },
    paged: args.has("page_size") && args.has("page_num"),
    startField: start.name,
    endField: end.name,
    titleField: firstField(session, TITLE_CANDIDATES)?.name ?? null,
    unitField: unit ? unit.name : null,
    unitSubject: Boolean(field(unitType, "subject")),
    location,
    staff,
    partial: Object.keys(schema.errors ?? {}).length > 0,
  };
}

/** The fields requested for each session, one selection per line. */
export function lessonSelections(plan: LessonQueryPlan): string[] {
  const person = plan.staff.kind === "session" && plan.staff.generic ? "id entityType displayName" : PERSON_FIELDS;
  const unitInner = [
    "id displayName",
    plan.unitSubject ? "subject { displayName }" : null,
    plan.staff.kind === "unit" ? `${plan.staff.unitField} { ${PERSON_FIELDS} }` : null,
  ].filter(Boolean).join(" ");
  return [
    `id ${plan.startField} ${plan.endField}`,
    plan.titleField,
    plan.location
      ? plan.location.kind === "text"
        ? plan.location.fields.join(" ")
        : plan.location.via
          ? `${plan.location.field} { ${plan.location.via} { ${plan.location.nameField} } }`
          : `${plan.location.field} { ${plan.location.nameField} }`
      : null,
    plan.unitField ? `${plan.unitField} { ${unitInner} }` : null,
    plan.staff.kind === "session"
      ? plan.staff.via
        ? `${plan.staff.field} { ${plan.staff.via} { ${PERSON_FIELDS} } }`
        : `${plan.staff.field} { ${person} }`
      : plan.staff.kind === "slot"
        ? `${plan.staff.slotField} { ${plan.staff.listField} { effectiveDate endDate staff { ${PERSON_FIELDS} } } }`
        : null,
  ].filter((s): s is string => Boolean(s));
}

function sessionQuery(plan: Pick<LessonQueryPlan, "root" | "paged" | "dateArgs">, selections: string[], date: string, nextDate: string, page: number, pageSize: number): string {
  const paging = plan.paged ? `page_size: ${pageSize}, page_num: ${page}, ` : "";
  return `{
  ${plan.root}(${paging}${plan.dateArgs.after}: ${JSON.stringify(date)}, ${plan.dateArgs.before}: ${JSON.stringify(nextDate)}) {
    ${selections.join("\n    ")}
  }
}`;
}

export function buildLessonQuery(plan: LessonQueryPlan, date: string, nextDate: string, page: number, pageSize: number): string {
  return sessionQuery(plan, lessonSelections(plan), date, nextDate, page, pageSize);
}

const londonParts = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/** London wall-clock "YYYY-MM-DDTHH:MM" for an instant. */
export function londonWallClock(instant: Date): string {
  const parts = londonParts.formatToParts(instant);
  const p = (name: string) => parts.find((part) => part.type === name)?.value ?? "";
  return `${p("year")}-${p("month")}-${p("day")}T${p("hour")}:${p("minute")}`;
}

/**
 * Arbor datetimes without an offset are the school's local time. Treating them
 * as UTC (what `new Date()` does on a UTC server) would shift every lesson by an
 * hour during British Summer Time.
 */
export function arborWallTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const text = value.trim();
  const match = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/);
  if (!match) return null;
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(text)) return `${match[1]}T${match[2]}:${match[3]}`;
  const instant = new Date(text);
  return Number.isNaN(instant.getTime()) ? null : londonWallClock(instant);
}

type Person = { id?: string; legalFirstName?: string | null; legalLastName?: string | null; preferredFirstName?: string | null; preferredLastName?: string | null };
type Row = Record<string, any>;

const asList = <T>(value: T | T[] | null | undefined): T[] => (Array.isArray(value) ? value : value ? [value] : []);
const isPerson = (p: Person | null | undefined): p is Person & { id: string } =>
  Boolean(p?.id && (p.legalFirstName || p.legalLastName || p.preferredFirstName || p.preferredLastName));

export function parseLessonRows(rows: Row[], plan: LessonQueryPlan): ArborLesson[] {
  return rows.flatMap((row) => {
    const start = arborWallTime(row[plan.startField]);
    const end = arborWallTime(row[plan.endField]);
    if (!row.id || !start || !end) return [];
    const date = start.slice(0, 10);
    const unit = plan.unitField ? row[plan.unitField] : null;
    const subject = unit ? arborAcademicUnitSubject(unit.subject?.displayName, unit.displayName) : "";
    const title = (plan.titleField ? row[plan.titleField] : null) as string | null;
    const className = unit?.displayName?.trim() || title?.trim() || subject;

    const staffPlan = plan.staff;
    let people: Array<Person | null | undefined> = [];
    if (staffPlan.kind === "session" && staffPlan.generic) {
      people = asList(row[staffPlan.field])
        .filter((entry: Row) => entry?.id && (!entry.entityType || /staff/i.test(String(entry.entityType))))
        .map((entry: Row) => ({ id: String(entry.id), preferredFirstName: String(entry.displayName ?? "").trim() || null, preferredLastName: null, legalFirstName: null, legalLastName: null }));
    } else if (staffPlan.kind === "session") people = asList(row[staffPlan.field]).map((entry: Row) => (staffPlan.via ? entry?.[staffPlan.via] : entry));
    else if (staffPlan.kind === "slot") {
      // A slot keeps every allocation it has had; only those still current on the lesson date count.
      people = asList(row[staffPlan.slotField]?.[staffPlan.listField])
        .filter((entry: Row) => (!entry?.endDate || String(entry.endDate).slice(0, 10) >= date) && (!entry?.effectiveDate || String(entry.effectiveDate).slice(0, 10) <= date))
        .map((entry: Row) => entry?.staff);
    } else people = asList(unit?.[staffPlan.unitField]);
    const staff = [...new Map(people.filter(isPerson).map((p) => [p.id, { id: p.id, fullName: arborPersonName({
      legalFirstName: p.legalFirstName ?? null, legalLastName: p.legalLastName ?? null, preferredFirstName: p.preferredFirstName ?? null, preferredLastName: p.preferredLastName ?? null,
    }) }])).values()];

    let room: string | null = null;
    const loc = plan.location;
    if (loc?.kind === "text") room = loc.fields.map((f) => row[f]).find((v): v is string => typeof v === "string" && v.trim() !== "")?.trim() ?? null;
    else if (loc) {
      const names = asList(row[loc.field]).map((entry: Row) => (loc.via ? entry?.[loc.via] : entry)?.[loc.nameField]);
      room = names.filter((r): r is string => typeof r === "string" && r.trim() !== "").join(" / ") || null;
    }
    if (!className || !staff.length) return [];
    return [{ id: String(row.id), start, end, className, subject: subject || className, room, staff }];
  });
}

/**
 * God Mode diagnostics: asks Arbor for a few sessions one field group at a
 * time, so a field Arbor refuses ("Internal server error") is named rather
 * than failing the whole lesson query. Read-only.
 */
export async function probeLessonFields(credentials: ArborCredentials, date: string): Promise<Array<{ step: string; ok: boolean; error?: string; sample?: unknown }>> {
  const base = { root: LESSON_ROOT, paged: true, dateArgs: { after: "startDatetime_after", before: "startDatetime_before" } };
  const steps: Array<[string, string[]]> = [
    ["times", ["id startDatetime endDatetime"]],
    ["names and rooms", ["id sessionName locationDisplayName locationText"]],
    ["class", ["id academicUnit { id displayName subject { displayName } }"]],
    ["session staff", ["id staff { id entityType displayName }"]],
    ["timetable slot staff", [`id timetableSlot { timetableSlotStaff { effectiveDate endDate staff { ${PERSON_FIELDS} } } }`]],
  ];
  const results = [];
  for (const [step, selections] of steps) {
    try {
      const data = await runArborGraphqlQuery<Record<string, Row[]>>(credentials, sessionQuery(base, selections, date, nextDay(date), 0, 3));
      results.push({ step, ok: true, sample: (data[LESSON_ROOT] ?? []).slice(0, 2) });
    } catch (error) {
      results.push({ step, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  // Other routes to the same data, to tell a missing permission from a bad filter.
  const extra: Array<[string, string]> = [
    ["sessions, no date filter", `{ ${LESSON_ROOT}(page_size: 2, page_num: 0) { id startDatetime } }`],
    ["sessions, datetime filter", `{ ${LESSON_ROOT}(page_size: 2, page_num: 0, startDatetime_after: "${date} 00:00:00", startDatetime_before: "${nextDay(date)} 00:00:00") { id startDatetime } }`],
    ["sessions via a class", `{ AcademicUnitEnrolment(page_size: 1, page_num: 0) { academicUnit { id displayName nextSession { id startDatetime endDatetime } } } }`],
    ["weekly timetable slots", `{ TimetableSlot(page_size: 3, page_num: 0) { id displayName dayOfCycle dayOfWeek startTime endTime frequency effectiveDate endDate timetableSlotLocations { effectiveDate endDate location { roomName shortName } } timetableSlotStaff { effectiveDate endDate staff { ${PERSON_FIELDS} } } } }`],
    ["timetable periods", `{ TimetablePeriod(page_size: 12, page_num: 0) { id displayName dayOfCycle dayOfWeek startTime endTime } }`],
  ];
  for (const [step, query] of extra) {
    try {
      const data = await runArborGraphqlQuery<Record<string, unknown>>(credentials, query);
      results.push({ step, ok: true, sample: data });
    } catch (error) {
      results.push({ step, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}

const TYPE_FIELDS = "name fields { name type { kind name ofType { kind name ofType { kind name ofType { kind name } } } } }";
type TypeRef = { kind: string; name: string | null; ofType: TypeRef | null };

function unwrap(ref: TypeRef): { typeName: string | null; kind: string; isList: boolean } {
  let current: TypeRef | null = ref;
  let isList = false;
  while (current && (current.kind === "NON_NULL" || current.kind === "LIST")) {
    if (current.kind === "LIST") isList = true;
    current = current.ofType;
  }
  return { typeName: current?.name ?? null, kind: current?.kind ?? "SCALAR", isList };
}

const toType = (name: string, raw: { fields: Array<{ name: string; type: TypeRef }> } | null): IntrospectedType | null =>
  raw ? { name, fields: raw.fields.map((f) => ({ name: f.name, ...unwrap(f.type) })) } : null;

/**
 * Reads the parts of Arbor's schema the lesson query depends on. Read-only.
 * Each type is asked for separately: Arbor answers "Internal server error" for
 * some type lookups, and one failure in a combined request loses every answer.
 */
export async function inspectArborLessonSchema(credentials: ArborCredentials): Promise<LessonSchema> {
  const errors: Record<string, string> = {};
  const readType = async (name: string): Promise<IntrospectedType | null> => {
    try {
      const data = await runArborGraphqlQuery<{ t: { fields: Array<{ name: string; type: TypeRef }> } | null }>(credentials, `{ t: __type(name: ${JSON.stringify(name)}) { ${TYPE_FIELDS} } }`);
      return toType(name, data.t);
    } catch (error) {
      errors[name] = error instanceof Error ? error.message : String(error);
      return null;
    }
  };

  let rootArgs: string[] | null = null;
  try {
    const data = await runArborGraphqlQuery<{ __schema: { queryType: { fields: Array<{ name: string; args: Array<{ name: string }> }> } | null } }>(credentials, `{ __schema { queryType { fields { name args { name } } } } }`);
    const root = (data.__schema?.queryType?.fields ?? []).find((f) => f.name === LESSON_ROOT);
    rootArgs = root ? root.args.map((a) => a.name) : null;
  } catch (error) {
    errors.__schema = error instanceof Error ? error.message : String(error);
  }

  const types: Record<string, IntrospectedType | null> = {};
  const read = await Promise.all(LESSON_RELATED_TYPES.map(readType));
  LESSON_RELATED_TYPES.forEach((name, i) => { types[name] = read[i]; });

  // A relation may point at a type outside the guessed list (e.g. "SessionRoom"); fetch those too.
  const session = types[LESSON_ROOT];
  const extra = [...new Set(
    (session?.fields ?? [])
      .filter((f) => f.kind === "OBJECT" && f.typeName && !(f.typeName in types) && [...LOCATION_CANDIDATES, ...STAFF_CANDIDATES].includes(f.name))
      .map((f) => f.typeName!),
  )];
  const more = await Promise.all(extra.map(readType));
  extra.forEach((name, i) => { types[name] = more[i]; });
  return { rootArgs, types, errors };
}

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

const PAGE_SIZE = 500;
const MAX_PAGES = 10;

/** Every lesson on one school date (London), straight from Arbor. */
export async function listArborLessonsOnDate(credentials: ArborCredentials, date: string, plan?: LessonQueryPlan): Promise<{ lessons: ArborLesson[]; plan: LessonQueryPlan }> {
  const resolved = plan ?? planLessonQuery(await inspectArborLessonSchema(credentials));
  const lessons: ArborLesson[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await runArborGraphqlQuery<Record<string, Row[]>>(credentials, buildLessonQuery(resolved, date, nextDay(date), page, PAGE_SIZE));
    const rows = data[resolved.root] ?? [];
    lessons.push(...parseLessonRows(rows, resolved).filter((lesson) => lesson.start.startsWith(date)));
    if (!resolved.paged || rows.length < PAGE_SIZE) break;
  }
  return { lessons, plan: resolved };
}
