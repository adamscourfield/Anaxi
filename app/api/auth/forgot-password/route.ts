import { NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { sendPasswordResetEmail, createPasswordSetToken } from "@/lib/email";
import { getAppUrl } from "@/lib/email/format";
import { checkRateLimit, clientIp } from "@/lib/rateLimit";
import { forgotPasswordBodySchema } from "@/lib/validation/schemas";

const TOKEN_EXPIRY_HOURS = 1;
/** Upper bound on schools listed in the email for one address. */
const MAX_ACCOUNTS = 10;

export async function POST(req: Request) {
  const limit = await checkRateLimit(`forgot-password:${clientIp(req)}`, { max: 10, windowMs: 60_000 });
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Too many attempts. Try again shortly." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec ?? 60) } },
    );
  }

  const genericOk = NextResponse.json({ ok: true });

  let parsed: { email: string; tenantId?: string };
  try {
    parsed = forgotPasswordBodySchema.parse(await req.json());
  } catch {
    return genericOk;
  }

  const normalizedEmail = parsed.email;
  const users = await prisma.user.findMany({
    where: {
      email: normalizedEmail,
      isActive: true,
      ...(parsed.tenantId ? { tenantId: parsed.tenantId } : {}),
    },
    select: { id: true, fullName: true, email: true, tenantId: true, tenant: { select: { name: true } } },
    orderBy: { id: "asc" },
    take: MAX_ACCOUNTS,
  });

  if (users.length === 0) return genericOk;

  // One email address can belong to accounts at several schools (a trust's
  // staff, or someone who moved school). They get one email and one link;
  // /api/auth/reset-password applies the new password to every active
  // account with this address, so they can sign in to all of them again.
  const user = users[0];
  const rawToken = await createPasswordSetToken(user.id, TOKEN_EXPIRY_HOURS);
  const resetUrl = `${getAppUrl()}/login/reset-password?token=${rawToken}`;
  const result = await sendPasswordResetEmail({
    to: user.email,
    fullName: user.fullName,
    resetUrl,
    tenantId: user.tenantId,
    schoolNames: users.length > 1 ? users.map((u) => u.tenant?.name).filter((n): n is string => Boolean(n)) : null,
  });
  if (result.status !== "sent") {
    logger.warn("auth.forgotPassword.emailNotSent", { userId: user.id, tenantId: user.tenantId, status: result.status });
  }

  return genericOk;
}
