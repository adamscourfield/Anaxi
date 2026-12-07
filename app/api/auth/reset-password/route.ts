import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { withApi } from "@/lib/apiRoute";
import { resetPasswordBodySchema } from "@/lib/validation/schemas";

export const POST = withApi(async function POST(req: Request) {
  let token: string;
  let password: string;
  try {
    ({ token, password } = resetPasswordBodySchema.parse(await req.json()));
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const passwordHash = await bcrypt.hash(password, 12);

  const updated = await prisma.$transaction(async (tx) => {
    const record = await tx.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: { select: { id: true, email: true } } },
    });

    if (!record || record.usedAt || record.expiresAt < new Date()) {
      return null;
    }

    const marked = await tx.passwordResetToken.updateMany({
      where: { id: record.id, usedAt: null },
      data: { usedAt: new Date() },
    });

    if (marked.count !== 1) return null;

    await tx.user.update({
      where: { id: record.userId },
      data: { passwordHash },
    });

    // One password for the person at every school: apply it to every active
    // account with this email. The link went to that mailbox, which is the
    // same proof a reset of each account separately would rely on, and the
    // shared hash is what links the accounts for switching school
    // (lib/linkedAccounts.ts). Outstanding links for those accounts are spent.
    const others = await tx.user.findMany({
      where: { email: record.user.email, isActive: true, id: { not: record.userId } },
      select: { id: true },
    });
    if (others.length) {
      const ids = others.map((o) => o.id);
      await tx.user.updateMany({ where: { id: { in: ids } }, data: { passwordHash } });
      await tx.passwordResetToken.updateMany({
        where: { userId: { in: ids }, usedAt: null },
        data: { usedAt: new Date() },
      });
    }

    return record;
  });

  if (!updated) {
    return NextResponse.json(
      { error: "This reset link is invalid or has expired. Please request a new one." },
      { status: 400 }
    );
  }

  return NextResponse.json({ ok: true });
});
