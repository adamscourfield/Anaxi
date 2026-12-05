import { NextResponse } from "next/server";
import { getSessionUserOrThrow } from "@/lib/auth";
import { withApi } from "@/lib/apiRoute";
import { requireFeature, requireRole } from "@/lib/guards";
import { getTeachingNow } from "@/modules/home/teachingNow";

export const dynamic = "force-dynamic";

/** Live "who is teaching now" for the leadership home, read from the school's Arbor timetable. */
export const GET = withApi(async function GET(req: Request) {
  const user = await getSessionUserOrThrow();
  requireRole(user, ["ADMIN", "SLT", "SUPER_ADMIN"]);
  await requireFeature(user.tenantId, "OBSERVATIONS");
  const force = new URL(req.url).searchParams.get("refresh") === "1";
  const result = await getTeachingNow(user.tenantId, new Date(), { force });
  return NextResponse.json(result, { headers: { "Cache-Control": "private, no-store" } });
});
