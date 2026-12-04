import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  admin: vi.fn(),
  csrf: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  audit: vi.fn(),
  raw: vi.fn(),
  scan: vi.fn(),
}));
vi.mock("@/lib/admin", () => ({ requireSuperAdminUser: mocks.admin }));
vi.mock("@/lib/csrf", () => ({ assertCsrfFromForm: mocks.csrf }));
vi.mock("@/lib/integrationSecrets", () => ({ decryptCredentials: () => ({ schoolHostname: "school", username: "u", password: "p" }) }));
vi.mock("@/lib/integrations/arbor/healthScan", () => ({ runArborHealthScan: mocks.scan }));
vi.mock("@/lib/apiRoute", () => ({ withApi: (handler: unknown) => handler }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    sharedIntegration: { findFirst: mocks.findFirst, update: mocks.update },
    auditLog: { create: mocks.audit },
    $executeRaw: mocks.raw,
  },
}));

import { POST } from "@/app/api/god/integrations/arbor/scan/route";

function request() {
  const body = new FormData();
  body.set("csrfToken", "token");
  return new Request("https://www.anaxi.io/api/god/integrations/arbor/scan?connectionId=conn-1", { method: "POST", body });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.admin.mockResolvedValue({ id: "admin-1" });
  mocks.csrf.mockResolvedValue(undefined);
  mocks.findFirst.mockResolvedValue({
    id: "conn-1",
    credentialsCiphertext: "cipher",
    config: { schoolHostname: "school", assessmentSync: { definitions: [{ id: "a1", label: "P8 GCSE English Autumn" }], historicComplete: true } },
  });
  mocks.scan.mockResolvedValue({
    at: "2026-12-04T09:30:00.000Z",
    probes: [{ feed: "connection", ok: true, detail: "ok", ms: 10 }, { feed: "behaviour", ok: false, detail: "blocked", ms: 10 }],
    catalogue: { total: 2, added: [{ id: "a2", label: "P8 GCSE Maths Autumn" }], removed: [] },
  });
});

it("scans the selected connection, writes only its own result, and returns to the health panel", async () => {
  const response = await (POST as (req: Request) => Promise<Response>)(request());
  expect(mocks.findFirst.mock.calls[0][0].where).toEqual({ provider: "ARBOR", id: "conn-1" });
  expect(mocks.scan.mock.calls[0][1]).toEqual([{ id: "a1", label: "P8 GCSE English Autumn" }]);
  // Only the lastHealthScan key is written, so concurrent worker progress survives.
  expect(mocks.update).not.toHaveBeenCalled();
  const [sql, payload, id] = mocks.raw.mock.calls[0];
  expect(sql.join("?")).toContain("jsonb_set");
  expect(sql.join("?")).toContain("{lastHealthScan}");
  expect(JSON.parse(payload).catalogue.added).toHaveLength(1);
  expect(id).toBe("conn-1");
  expect(mocks.audit.mock.calls[0][0].data.afterJson).toEqual({ failed: ["behaviour"], newAssessments: 1 });
  expect(response.status).toBe(303);
  const location = new URL(response.headers.get("location")!);
  expect(location.pathname).toBe("/god/integrations/arbor");
  expect(location.searchParams.get("connectionId")).toBe("conn-1");
  expect(location.searchParams.get("scan")).toBe("issues");
  expect(location.hash).toBe("#health");
});

it("reads nothing when the CSRF token is stale", async () => {
  mocks.csrf.mockRejectedValue(new Error("bad"));
  const response = await (POST as (req: Request) => Promise<Response>)(request());
  expect(mocks.scan).not.toHaveBeenCalled();
  expect(new URL(response.headers.get("location")!).searchParams.get("csrf")).toBe("expired");
});

it("requires a super admin", async () => {
  mocks.admin.mockRejectedValue(new Error("forbidden"));
  await expect((POST as (req: Request) => Promise<Response>)(request())).rejects.toThrow("forbidden");
  expect(mocks.scan).not.toHaveBeenCalled();
});
