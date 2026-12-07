import { beforeEach, describe, expect, it, vi } from "vitest";

const tx = {
  passwordResetToken: { findUnique: vi.fn(), updateMany: vi.fn() },
  user: { update: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
};
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: (fn: (t: typeof tx) => unknown) => fn(tx) } }));
vi.mock("@/lib/apiRoute", () => ({ withApi: (fn: unknown) => fn }));
vi.mock("bcryptjs", () => ({ default: { hash: async () => "NEW_HASH" } }));

const { POST } = await import("@/app/api/auth/reset-password/route");
const post = (body: unknown) => POST(new Request("https://www.anaxi.io/api/auth/reset-password", { method: "POST", body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  tx.passwordResetToken.findUnique.mockResolvedValue({ id: "tok1", userId: "u1", usedAt: null, expiresAt: new Date(Date.now() + 60_000), user: { id: "u1", email: "ada@trust.org" } });
  tx.passwordResetToken.updateMany.mockResolvedValue({ count: 1 });
});

describe("POST /api/auth/reset-password", () => {
  it("sets the new password on every active account with the same email and spends their other links", async () => {
    tx.user.findMany.mockResolvedValue([{ id: "u2" }, { id: "u3" }]);
    const res = await post({ token: "raw", password: "correct horse" });
    expect(await res.json()).toEqual({ ok: true });
    expect(tx.user.update).toHaveBeenCalledWith({ where: { id: "u1" }, data: { passwordHash: "NEW_HASH" } });
    expect(tx.user.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { email: "ada@trust.org", isActive: true, id: { not: "u1" } } }));
    expect(tx.user.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["u2", "u3"] } }, data: { passwordHash: "NEW_HASH" } });
    expect(tx.passwordResetToken.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { userId: { in: ["u2", "u3"] }, usedAt: null } }));
  });

  it("leaves other accounts alone when there are none", async () => {
    tx.user.findMany.mockResolvedValue([]);
    await post({ token: "raw", password: "correct horse" });
    expect(tx.user.updateMany).not.toHaveBeenCalled();
  });

  it("rejects a used or expired link", async () => {
    tx.passwordResetToken.findUnique.mockResolvedValue({ id: "tok1", userId: "u1", usedAt: new Date(), expiresAt: new Date(Date.now() + 60_000), user: { id: "u1", email: "a@b.c" } });
    const res = await post({ token: "raw", password: "correct horse" });
    expect(res.status).toBe(400);
    expect(tx.user.update).not.toHaveBeenCalled();
  });
});
