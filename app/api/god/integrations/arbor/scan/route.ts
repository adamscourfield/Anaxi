import { NextResponse } from "next/server";
import { arborConnectionId, arborConnectionWhere } from "@/lib/integrations/arbor/connectionScope";
import { requireSuperAdminUser } from "@/lib/admin";
import { withApi } from "@/lib/apiRoute";
import { assertCsrfFromForm } from "@/lib/csrf";
import { decryptCredentials } from "@/lib/integrationSecrets";
import { ArborClient } from "@/lib/integrations/arbor/client";
import { runArborHealthScan } from "@/lib/integrations/arbor/healthScan";
import type { ArborCredentials } from "@/lib/integrations/arbor/types";
import { PLATFORM_TENANT_ID } from "@/lib/constants";
import { prisma } from "@/lib/prisma";

// Ten small reads plus the assessment catalogue, one after another.
export const maxDuration = 120;

function backToHealth(req: Request, params: Record<string, string>) {
  const url = new URL("/god/integrations/arbor", req.url);
  const connectionId = arborConnectionId(req);
  if (connectionId) url.searchParams.set("connectionId", connectionId);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  url.hash = "health";
  return NextResponse.redirect(url, 303);
}

/**
 * Read-only Arbor health scan for God Mode. Checks every feed Anaxi reads and
 * compares Arbor's assessment catalogue with the one Anaxi has saved. It never
 * writes to Arbor or to school data: it only records the scan result on the
 * connection so the page can show it.
 */
export const POST = withApi(async function POST(req: Request) {
  const actor = await requireSuperAdminUser();
  const form = await req.formData();
  try {
    await assertCsrfFromForm(form);
  } catch {
    return backToHealth(req, { csrf: "expired" });
  }

  const db = prisma as any;
  const integration = await db.sharedIntegration.findFirst({ where: arborConnectionWhere(req) });
  if (!integration?.credentialsCiphertext) return backToHealth(req, { scan: "not-configured" });

  const config = integration.config && typeof integration.config === "object" ? integration.config as Record<string, unknown> : {};
  const assessmentState = config.assessmentSync && typeof config.assessmentSync === "object" ? config.assessmentSync as { definitions?: Array<{ id: string; label: string }> } : {};
  const savedCatalogue = Array.isArray(assessmentState.definitions)
    ? assessmentState.definitions.filter((definition) => typeof definition?.id === "string" && typeof definition?.label === "string")
    : [];

  const client = new ArborClient(decryptCredentials<ArborCredentials>(integration.credentialsCiphertext));
  const result = await runArborHealthScan(client, savedCatalogue);
  const failed = result.probes.filter((probe) => !probe.ok).map((probe) => probe.feed);

  // Write only the lastHealthScan key, atomically. The probes take several
  // seconds, and scheduled workers (assessment import, attendance, discovery)
  // save their own progress in this same config meanwhile. Writing back the
  // whole config read before the scan would roll their progress back.
  // The added/removed lists are bounded so a large new term cannot bloat the row.
  const stored = { ...result, catalogue: { ...result.catalogue, added: result.catalogue.added.slice(0, 200), removed: result.catalogue.removed.slice(0, 200) } };
  await prisma.$executeRaw`UPDATE "SharedIntegration" SET "config" = jsonb_set(COALESCE("config", '{}'::jsonb), '{lastHealthScan}', ${JSON.stringify(stored)}::jsonb, true) WHERE "id" = ${integration.id}`;
  await db.auditLog.create({
    data: {
      tenantId: PLATFORM_TENANT_ID,
      actorUserId: actor.id,
      action: "integration.arbor.health_scan",
      targetType: "SharedIntegration",
      targetId: integration.id,
      afterJson: { failed, newAssessments: result.catalogue.added.length },
    },
  });

  return backToHealth(req, { scan: failed.length ? "issues" : "ok" });
});
