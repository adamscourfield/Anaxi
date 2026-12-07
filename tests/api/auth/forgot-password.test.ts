import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.fn();
vi.mock("@/lib/prisma", () => ({ prisma: { user: { findMany: (...a: unknown[]) => findMany(...a) } } }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: async () => ({ allowed: true }), clientIp: () => "1.1.1.1" }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
const createPasswordSetToken = vi.fn(async (userId: string) => `tok-${userId}`);
const sendPasswordResetEmail = vi.fn(async () => ({ status: "sent" as const }));
vi.mock("@/lib/email", () => ({
  createPasswordSetToken: (...a: [string]) => createPasswordSetToken(...a),
  sendPasswordResetEmail: (...a: unknown[]) => sendPasswordResetEmail(...(a as [])),
}));
vi.mock("@/lib/email/format", () => ({ getAppUrl: () => "https://www.anaxi.io" }));

const { POST } = await import("@/app/api/auth/forgot-password/route");
const post = (body: unknown) => POST(new Request("https://www.anaxi.io/api/auth/forgot-password", { method: "POST", body: JSON.stringify(body) }));

beforeEach(() => vi.clearAllMocks());

describe("POST /api/auth/forgot-password", () => {
  it("sends one link for a single account, without naming a school", async () => {
    findMany.mockResolvedValue([{ id: "u1", fullName: "Ada", email: "ada@school.org", tenantId: "t1", tenant: { name: "Goresbrook" } }]);
    const res = await post({ email: " Ada@School.org " });
    expect(await res.json()).toEqual({ ok: true });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ email: "ada@school.org" }) }));
    expect(sendPasswordResetEmail).toHaveBeenCalledTimes(1);
    expect(sendPasswordResetEmail).toHaveBeenCalledWith(expect.objectContaining({ resetUrl: "https://www.anaxi.io/login/reset-password?token=tok-u1", schoolNames: null }));
  });

  it("sends one link naming every school when one address has several accounts (previously sent nothing)", async () => {
    findMany.mockResolvedValue([
      { id: "u1", fullName: "Ada", email: "ada@trust.org", tenantId: "t1", tenant: { name: "Goresbrook Secondary" } },
      { id: "u2", fullName: "Ada", email: "ada@trust.org", tenantId: "t2", tenant: { name: "Goresbrook Primary" } },
    ]);
    await post({ email: "ada@trust.org" });
    expect(createPasswordSetToken.mock.calls.map((c) => c[0])).toEqual(["u1"]);
    expect(sendPasswordResetEmail).toHaveBeenCalledTimes(1);
    expect(sendPasswordResetEmail).toHaveBeenCalledWith(expect.objectContaining({ schoolNames: ["Goresbrook Secondary", "Goresbrook Primary"] }));
  });

  it("answers the same way for unknown addresses and sends nothing", async () => {
    findMany.mockResolvedValue([]);
    const res = await post({ email: "nobody@school.org" });
    expect(await res.json()).toEqual({ ok: true });
    expect(sendPasswordResetEmail).not.toHaveBeenCalled();
  });
});
