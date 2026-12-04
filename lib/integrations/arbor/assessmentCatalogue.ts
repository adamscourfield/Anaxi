import { arborAssessmentFamily, arborAssessmentLabel } from "@/lib/integrations/arbor/assessmentPolicy";

export type CatalogueDefinition = { id: string; label: string };

type RawDefinition = { id: string; displayName: string | null; assessmentName: string | null; assessmentShortName: string | null };

/** GCSE first, then A-Level, Year 10 percentage, then KS3 percentage. */
export function catalogueDefinitionPriority(definition: { label: string }): number {
  const family = arborAssessmentFamily(definition.label);
  return family === "GCSE" ? 0 : family === "A_LEVEL" ? 1 : family === "Y10_PERCENTAGE" ? 2 : 3;
}

/**
 * Turns Arbor's raw assessment catalogue into the definitions Anaxi tracks:
 * only the agreed assessment families, in discovery priority order.
 */
export function toCatalogueDefinitions(raw: RawDefinition[]): CatalogueDefinition[] {
  return raw
    .map((definition) => ({ id: definition.id, label: arborAssessmentLabel(definition) }))
    .filter((definition) => Boolean(arborAssessmentFamily(definition.label)))
    .sort((a, b) => catalogueDefinitionPriority(a) - catalogueDefinitionPriority(b) || a.label.localeCompare(b.label));
}

/** Compares a fresh Arbor catalogue with the one Anaxi last saved. */
export function diffCatalogue(saved: Array<{ id: string; label: string }> | undefined, fresh: CatalogueDefinition[]) {
  const savedIds = new Set((saved ?? []).map((definition) => definition.id));
  const freshIds = new Set(fresh.map((definition) => definition.id));
  return {
    added: fresh.filter((definition) => !savedIds.has(definition.id)),
    removed: (saved ?? []).filter((definition) => !freshIds.has(definition.id)).map(({ id, label }) => ({ id, label })),
  };
}
