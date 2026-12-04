import { beforeEach, expect, it, vi } from "vitest";
import { mapArborAssessment, mapArborAssessmentForYearGroup } from "@/lib/integrations/arbor/assessmentPolicy";

const mocks = vi.hoisted(() => ({
  cronAuth: vi.fn(),
  admin: vi.fn(),
  csrf: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  audit: vi.fn(),
  targets: vi.fn(),
}));
vi.mock("@/lib/cronAuth", () => ({ assertCronAuthorized: mocks.cronAuth }));
vi.mock("@/lib/admin", () => ({ requireSuperAdminUser: mocks.admin }));
vi.mock("@/lib/csrf", () => ({ assertCsrfFromForm: mocks.csrf }));
vi.mock("@/lib/integrationSecrets", () => ({ decryptCredentials: () => ({ schoolHostname: "school", username: "u", password: "p" }) }));
vi.mock("@/lib/integrations/arbor/client", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/integrations/arbor/client")>();
  class ArborClient {
    listProgressAssessmentBatchTargets = mocks.targets;
    listAssessmentMarksForDefinitionInRange = vi.fn().mockResolvedValue([]);
    listQualificationResultsInRange = vi.fn().mockResolvedValue([]);
  }
  return { ...original, ArborClient };
});
vi.mock("@/lib/prisma", () => ({
  prisma: {
    sharedIntegration: { findFirst: mocks.findFirst, update: mocks.update },
    auditLog: { create: mocks.audit },
    student: { findMany: vi.fn().mockResolvedValue([]) },
    user: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

import { POST } from "@/app/api/god/integrations/arbor/sync/assessments/route";

const autumnEnglish = { id: "def-eng", label: "P8 GCSE English Autumn", assessmentDate: "2025-11-14", yearGroups: ["Y11"], source: "BATCH" };
const autumnMaths = { id: "def-maths", label: "P8 GCSE Maths Autumn", assessmentDate: "2025-11-14", yearGroups: ["Y11"], source: "BATCH" };
const springEnglish = { id: "def-spring", label: "P8 GCSE English Spring", assessmentDate: "2026-03-13", yearGroups: ["Y11"], source: "BATCH" };

function cycleKey(definition: { label: string; assessmentDate: string }) {
  const mapping = mapArborAssessment(definition.label, definition.assessmentDate, null);
  return mapping ? mapArborAssessmentForYearGroup(mapping, "Y11")?.cycleExternalId ?? null : null;
}

function request(key: string) {
  const body = new FormData();
  body.set("csrfToken", "token");
  body.set("importCycleKey", key);
  return new Request("https://www.anaxi.io/api/god/integrations/arbor/sync/assessments?connectionId=conn-1", { method: "POST", body });
}

let config: Record<string, unknown>;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.cronAuth.mockReturnValue(new Response(null, { status: 401 }));
  mocks.admin.mockResolvedValue({ id: "admin-1" });
  mocks.csrf.mockResolvedValue(undefined);
  mocks.targets.mockResolvedValue([]);
  config = {
    assessmentApprovedCycleKeys: [],
    assessmentSync: { historicalDefinitions: [autumnEnglish, autumnMaths, springEnglish], historicDiscoveryVersion: 23, historicComplete: true },
  };
  mocks.findFirst.mockResolvedValue({ id: "conn-1", status: "CONNECTED", credentialsCiphertext: "cipher", config, schools: [] });
});

it("the sample definitions map to two different cycles", () => {
  expect(cycleKey(autumnEnglish)).toBeTruthy();
  expect(cycleKey(autumnEnglish)).toBe(cycleKey(autumnMaths));
  expect(cycleKey(springEnglish)).not.toBe(cycleKey(autumnEnglish));
});

it("approves the chosen cycle and imports only its sheets", async () => {
  const key = cycleKey(autumnEnglish)!;
  const response = await POST(request(key));

  const approval = mocks.update.mock.calls[0][0].data.config;
  expect(approval.assessmentApprovedCycleKeys).toEqual([key]);
  expect(mocks.audit.mock.calls[0][0].data.afterJson).toMatchObject({ via: "import-cycle", cycleKey: key });

  const importedIds = mocks.targets.mock.calls.map((call) => call[0][0]).sort();
  expect(importedIds).toEqual(["def-eng", "def-maths"]);

  // The import's own save keeps the approval it just made.
  const finalConfig = mocks.update.mock.calls.at(-1)![0].data.config;
  expect(finalConfig.assessmentApprovedCycleKeys).toEqual([key]);
  expect(Object.keys(finalConfig.assessmentSync.historicImportOutcomes).sort()).toEqual(["def-eng", "def-maths"]);

  expect(response.status).toBe(303);
  const location = new URL(response.headers.get("location")!);
  expect(location.searchParams.get("assessmentImport")).toBe("success");
  expect(location.searchParams.get("assessmentImportCycle")).toBe(key);
  expect(location.hash).toBe("#assessments");
});

it("re-imports sheets that were already imported when asked for that cycle", async () => {
  const key = cycleKey(autumnEnglish)!;
  config.assessmentApprovedCycleKeys = [key];
  (config.assessmentSync as Record<string, unknown>).historicImportVersion = 10;
  (config.assessmentSync as Record<string, unknown>).historicImportOutcomes = {
    "def-eng": { at: new Date().toISOString(), imported: 50, reviewedMarks: 50, unlinkedStudents: 0, unmappedCohorts: 0, missingOwners: 0 },
  };
  await POST(request(key));
  expect(mocks.audit).not.toHaveBeenCalled();
  expect(mocks.targets.mock.calls.map((call) => call[0][0]).sort()).toEqual(["def-eng", "def-maths"]);
});

it("refuses a cycle that was never discovered", async () => {
  const response = await POST(request("made-up-cycle"));
  expect(mocks.update).not.toHaveBeenCalled();
  expect(new URL(response.headers.get("location")!).searchParams.get("assessmentImport")).toBe("unavailable");
});
