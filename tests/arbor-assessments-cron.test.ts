import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), sync: vi.fn() }));
vi.mock("@/lib/cronAuth", () => ({ assertCronAuthorized: mocks.auth }));
vi.mock("@/lib/integrations/arbor/runScheduledSync", () => ({ runScheduledArborSync: mocks.sync }));

import { GET } from "@/app/api/cron/arbor-assessments/route";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockReturnValue(null);
  mocks.sync.mockResolvedValue({ results: [], failed: 0 });
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

it("imports approved results when GitHub scheduling arrives outside 2am", async () => {
  // 01:32 Europe/London: the actual start time of a recent nightly run that was skipped.
  vi.setSystemTime(new Date("2026-12-04T01:32:00Z"));
  const response = await GET(new Request("https://www.anaxi.io/api/cron/arbor-assessments"));
  const body = await response.json();
  expect(response.status).toBe(200);
  expect(body).not.toHaveProperty("skipped");
  expect(mocks.sync).toHaveBeenCalledOnce();
  expect(mocks.sync.mock.calls[0][1]).toBe("/api/god/integrations/arbor/sync/assessments");
});

it("keeps the nightly import free of repeated discovery passes", async () => {
  vi.setSystemTime(new Date("2026-12-04T09:10:00Z"));
  await GET(new Request("https://www.anaxi.io/api/cron/arbor-assessments"));
  expect(mocks.sync.mock.calls.map((call) => call[1])).toEqual(["/api/god/integrations/arbor/sync/assessments"]);
});

it("runs exactly one read-only discovery pass in discovery mode", async () => {
  const response = await GET(new Request("https://www.anaxi.io/api/cron/arbor-assessments?discoveryOnly=1"));
  expect(response.status).toBe(200);
  expect(mocks.sync.mock.calls.map((call) => call[1])).toEqual(["/api/god/integrations/arbor/preview/assessments/history"]);
});

it("reports a failed connection as a partial result", async () => {
  mocks.sync.mockResolvedValue({ results: [{ ok: false }], failed: 1 });
  const response = await GET(new Request("https://www.anaxi.io/api/cron/arbor-assessments"));
  expect(response.status).toBe(207);
});

it("rejects calls without the cron secret", async () => {
  mocks.auth.mockReturnValue(new Response(null, { status: 401 }));
  const response = await GET(new Request("https://www.anaxi.io/api/cron/arbor-assessments"));
  expect(response.status).toBe(401);
  expect(mocks.sync).not.toHaveBeenCalled();
});
