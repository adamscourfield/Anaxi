import { NextResponse } from "next/server";
import { arborConnectionWhere } from "@/lib/integrations/arbor/connectionScope";
import { requireSuperAdminUser } from "@/lib/admin";
import { withApi } from "@/lib/apiRoute";
import { decryptCredentials } from "@/lib/integrationSecrets";
import { inspectArborLessonSchema, listArborLessonsOnDate, londonWallClock, planLessonQuery, probeLessonFields } from "@/lib/integrations/arbor/lessonSchedule";
import type { ArborCredentials } from "@/lib/integrations/arbor/types";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

/**
 * Read-only probe for the "teaching now" card: shows Arbor's real Session-related
 * schema, the query plan chosen from it, and a sample of lessons on a date
 * (?date=YYYY-MM-DD, default today in London). Nothing is written.
 */
export const GET = withApi(async function GET(req: Request) {
  await requireSuperAdminUser();
  const integration = await (prisma as any).sharedIntegration.findFirst({ where: arborConnectionWhere(req) });
  if (!integration?.credentialsCiphertext || integration.status !== "CONNECTED") {
    return NextResponse.json({ error: "Arbor is not connected" }, { status: 400 });
  }
  const credentials = decryptCredentials<ArborCredentials>(integration.credentialsCiphertext);
  const requested = new URL(req.url).searchParams.get("date");
  const date = requested && /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : londonWallClock(new Date()).slice(0, 10);
  let schema;
  try {
    schema = await inspectArborLessonSchema(credentials);
  } catch (error) {
    return NextResponse.json({ connection: integration.label, stage: "schema", error: error instanceof Error ? error.message : String(error) });
  }
  const fields = Object.fromEntries(Object.entries(schema.types).map(([name, type]) => [
    name,
    type ? type.fields.map((f) => `${f.name}: ${f.isList ? `[${f.typeName}]` : f.typeName}`) : "not exposed",
  ]));
  let plan = null;
  let planError: string | null = null;
  try { plan = planLessonQuery(schema); } catch (error) { planError = error instanceof Error ? error.message : String(error); }
  let sample: unknown = null;
  let lessonError: string | null = null;
  if (plan) {
    try {
      const { lessons } = await listArborLessonsOnDate(credentials, date, plan);
      sample = { date, total: lessons.length, withRoom: lessons.filter((l) => l.room).length, first: lessons.slice(0, 15) };
    } catch (error) { lessonError = error instanceof Error ? error.message : String(error); }
  }
  const fieldChecks = await probeLessonFields(credentials, date).catch((error) => [{ step: "all", ok: false, error: String(error) }]);
  return NextResponse.json({ connection: integration.label, date, fieldChecks, plan, planError, sample, lessonError, schemaErrors: schema.errors ?? {}, rootArgs: schema.rootArgs, fields });
});
