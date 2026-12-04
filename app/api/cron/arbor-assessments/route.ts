import { NextResponse } from "next/server";
import { assertCronAuthorized } from "@/lib/cronAuth";
import { runScheduledArborSync } from "@/lib/integrations/arbor/runScheduledSync";

// Waits on the paced import worker, which itself may run for up to 300s.
export const maxDuration = 300;

/**
 * Two modes, both protected by the cron secret:
 *
 * - default (nightly workflow): import one paced page of approved assessment
 *   results per call. The workflow repeats the call to finish the queue.
 * - `?discoveryOnly=1` (every 30 minutes): one read-only discovery pass that
 *   finds new and historic Arbor assessment cycles for God Mode review.
 *
 * There is deliberately no time-of-day gate. GitHub scheduled runs arrive
 * hours late, and an earlier "2am only" gate meant the nightly import was
 * skipped on every run from late October 2026. The import is idempotent and
 * paced, so a late run is safe. Attendance and behaviour already work this way.
 */
export async function GET(req: Request) {
  const denied = assertCronAuthorized(req); if (denied) return denied;
  const discoveryOnly = new URL(req.url).searchParams.get("discoveryOnly") === "1";

  if (discoveryOnly) {
    const discovery = await runScheduledArborSync(req, "/api/god/integrations/arbor/preview/assessments/history");
    return NextResponse.json({ historicDiscovery: discovery.results }, { status: discovery.failed ? 207 : 200 });
  }

  const sync = await runScheduledArborSync(req, "/api/god/integrations/arbor/sync/assessments");
  return NextResponse.json({ connections: sync.results }, { status: sync.failed ? 207 : 200 });
}
