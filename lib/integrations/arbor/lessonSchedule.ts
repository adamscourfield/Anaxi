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
};

type LocationPlan = { field: string; via: string | null; nameField: string };
type StaffPlan = { field: string; via: string | null } | { unitField: string };

export type LessonQueryPlan = {
  root: string;
  dateArgs: { after: string; before: string };
  paged: boolean;
  startField: string;
  endField: string;
  titleField: string | null;
  unitField: string | null;
  location: LocationPlan | null;
  staff: StaffPlan;
};

export const LESSON_ROOT = "Session";
const PERSON_FIELDS = "id legalFirstName legalLastName preferredFirstName preferredLastName";
const START_CANDIDATES = ["startDatetime", "startDateTime"];
const END_CANDIDATES = ["endDatetime", "endDateTime"];
const TITLE_CANDIDATES = ["sessionName", "displayName", "title"];
const LOCATION_CANDIDATES = ["location", "room", "locations", "rooms", "sessionLocations"];
const STAFF_CANDIDATES = ["staff", "sessionStaff", "staffMembers", "teachers", "timetabledStaff"];
const UNIT_STAFF_CANDIDATES = ["timetabledStaffByDateRange", "staff"];
const NAME_CANDIDATES = ["roomName", "shortName", "displayName", "name", "code"];

/** Type names Arbor might use for the objects a session points at. */
export const LESSON_RELATED_TYPES = [LESSON_ROOT, "AcademicUnit", "Room", "Location", "SessionStaff", "SessionLocation", "TimetableSlot", "TimetableSlotLocation", "TimetableSlotStaff", "TimetablePeriod", "AttendanceRegister"];

const field = (type: IntrospectedType | null | undefined, name: string) => type?.fields.find((f) => f.name === name) ?? null;
const firstField = (type: IntrospectedType | null | undefined, names: string[]) => names.map((n) => field(type, n)).find(Boolean) ?? null;
const scalarName = (type: IntrospectedType | null | undefined) =>
  NAME_CANDIDATES.find((n) => { const f = field(type, n); return f && f.kind !== "OBJECT"; }) ?? null;

/** Chooses which Session fields to request. Throws with the reason when the schema can't support the card. */
export function planLessonQuery(schema: LessonSchema): LessonQueryPlan {
  const session = schema.types[LESSON_ROOT];
  if (!session || !schema.rootArgs) throw new Error(`Arbor does not expose ${LESSON_ROOT} to this connection.`);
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
  const locationField = firstField(session, LOCATION_CANDIDATES);
  if (locationField?.typeName) {
    const target = schema.types[locationField.typeName];
    const direct = scalarName(target);
    if (direct) location = { field: locationField.name, via: null, nameField: direct };
    else {
      const room = firstField(target, ["room", "location"]);
      const roomName = room?.typeName ? scalarName(schema.types[room.typeName]) : null;
      if (room && roomName) location = { field: locationField.name, via: room.name, nameField: roomName };
    }
  }

  let staff: StaffPlan | null = null;
  const staffField = firstField(session, STAFF_CANDIDATES);
  if (staffField?.typeName === "Staff") staff = { field: staffField.name, via: null };
  else if (staffField?.typeName && field(schema.types[staffField.typeName], "staff")) staff = { field: staffField.name, via: "staff" };
  if (!staff && unit) {
    const unitStaff = firstField(unitType, UNIT_STAFF_CANDIDATES);
    if (unitStaff) staff = { unitField: unitStaff.name };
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
    location,
    staff,
  };
}

export function buildLessonQuery(plan: LessonQueryPlan, date: string, nextDate: string, page: number, pageSize: number): string {
  const unitStaff = "unitField" in plan.staff ? ` ${plan.staff.unitField} { ${PERSON_FIELDS} }` : "";
  const parts = [
    "id",
    plan.startField,
    plan.endField,
    plan.titleField,
    plan.unitField ? `${plan.unitField} { id displayName subject { displayName }${unitStaff} }` : null,
    plan.location
      ? plan.location.via
        ? `${plan.location.field} { ${plan.location.via} { ${plan.location.nameField} } }`
        : `${plan.location.field} { ${plan.location.nameField} }`
      : null,
    "field" in plan.staff
      ? plan.staff.via
        ? `${plan.staff.field} { ${plan.staff.via} { ${PERSON_FIELDS} } }`
        : `${plan.staff.field} { ${PERSON_FIELDS} }`
      : null,
  ].filter(Boolean);
  const paging = plan.paged ? `page_size: ${pageSize}, page_num: ${page}, ` : "";
  return `{
  ${plan.root}(${paging}${plan.dateArgs.after}: ${JSON.stringify(date)}, ${plan.dateArgs.before}: ${JSON.stringify(nextDate)}) {
    ${parts.join("\n    ")}
  }
}`;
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

type Person = { id: string; legalFirstName: string | null; legalLastName: string | null; preferredFirstName: string | null; preferredLastName: string | null };
type Row = Record<string, any>;

const asList = <T>(value: T | T[] | null | undefined): T[] => (Array.isArray(value) ? value : value ? [value] : []);

export function parseLessonRows(rows: Row[], plan: LessonQueryPlan): ArborLesson[] {
  return rows.flatMap((row) => {
    const start = arborWallTime(row[plan.startField]);
    const end = arborWallTime(row[plan.endField]);
    if (!row.id || !start || !end) return [];
    const unit = plan.unitField ? row[plan.unitField] : null;
    const subject = unit ? arborAcademicUnitSubject(unit.subject?.displayName, unit.displayName) : "";
    const title = (plan.titleField ? row[plan.titleField] : null) as string | null;
    const className = unit?.displayName?.trim() || title?.trim() || subject;
    const people: Person[] = "field" in plan.staff
      ? asList(row[plan.staff.field]).map((entry: Row) => (plan.staff as { via: string | null }).via ? entry?.[(plan.staff as { via: string }).via] : entry)
      : asList(unit?.[plan.staff.unitField]);
    const staff = [...new Map(people.filter((p) => p?.id).map((p) => [p.id, { id: p.id, fullName: arborPersonName(p) }])).values()];
    const rooms = plan.location
      ? asList(row[plan.location.field]).map((entry: Row) => (plan.location!.via ? entry?.[plan.location!.via] : entry)?.[plan.location!.nameField])
      : [];
    const room = rooms.filter((r): r is string => typeof r === "string" && r.trim() !== "").join(" / ") || null;
    if (!className || !staff.length) return [];
    return [{ id: String(row.id), start, end, className, subject: subject || className, room, staff }];
  });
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

/** Reads the parts of Arbor's schema the lesson query depends on. Read-only. */
export async function inspectArborLessonSchema(credentials: ArborCredentials): Promise<LessonSchema> {
  const aliases = LESSON_RELATED_TYPES.map((name, i) => `t${i}: __type(name: ${JSON.stringify(name)}) { ${TYPE_FIELDS} }`).join("\n");
  const data = await runArborGraphqlQuery<Record<string, any>>(credentials, `{
    __schema { queryType { fields { name args { name } } } }
    ${aliases}
  }`);
  const root = (data.__schema?.queryType?.fields ?? []).find((f: { name: string }) => f.name === LESSON_ROOT);
  const types: Record<string, IntrospectedType | null> = {};
  LESSON_RELATED_TYPES.forEach((name, i) => {
    const raw = data[`t${i}`];
    types[name] = raw ? { name, fields: raw.fields.map((f: { name: string; type: TypeRef }) => ({ name: f.name, ...unwrap(f.type) })) } : null;
  });
  // A relation may point at a type outside the guessed list (e.g. "SessionRoom"); fetch those too.
  const session = types[LESSON_ROOT];
  const extra = [...new Set(
    (session?.fields ?? [])
      .filter((f) => f.kind === "OBJECT" && f.typeName && !(f.typeName in types) && [...LOCATION_CANDIDATES, ...STAFF_CANDIDATES].includes(f.name))
      .map((f) => f.typeName!),
  )];
  if (extra.length) {
    const more = await runArborGraphqlQuery<Record<string, any>>(credentials, `{ ${extra.map((name, i) => `x${i}: __type(name: ${JSON.stringify(name)}) { ${TYPE_FIELDS} }`).join("\n")} }`);
    extra.forEach((name, i) => {
      const raw = more[`x${i}`];
      types[name] = raw ? { name, fields: raw.fields.map((f: { name: string; type: TypeRef }) => ({ name: f.name, ...unwrap(f.type) })) } : null;
    });
  }
  return { rootArgs: root ? root.args.map((a: { name: string }) => a.name) : null, types };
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
