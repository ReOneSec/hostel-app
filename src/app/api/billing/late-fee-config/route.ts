import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { createAuditLog, getIpAddress, getUserAgent } from "@/lib/audit";

// Per-month late-fee toggle. SUPER_ADMIN only — the setting is global
// (all hostels, all bill types). A missing row means DISABLED: a new
// month starts with the late fee OFF until an admin turns it on.
export async function GET() {
  try {
    const session = await auth();
    const user = session?.user;
    if (!user || user.role !== "SUPER_ADMIN") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;

    const rows = await prisma.lateFeeMonthConfig.findMany({
      orderBy: [{ year: "desc" }, { month: "desc" }],
    });
    const currentRow = rows.find((r) => r.year === year && r.month === month);

    return NextResponse.json({
      data: {
        current: { year, month, enabled: currentRow ? currentRow.enabled : false },
        months: rows.map((r) => ({ year: r.year, month: r.month, enabled: r.enabled })),
      },
    });
  } catch (error: any) {
    console.error("Error reading late fee config:", error);
    return NextResponse.json(
      { error: "Failed to read late fee config" },
      { status: 500 }
    );
  }
}

export async function PATCH(req: Request) {
  try {
    const session = await auth();
    const user = session?.user;
    if (!user || user.role !== "SUPER_ADMIN") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();
    const { year, month, enabled } = body;

    if (
      !Number.isInteger(year) || year < 2000 || year > 2100 ||
      !Number.isInteger(month) || month < 1 || month > 12 ||
      typeof enabled !== "boolean"
    ) {
      return NextResponse.json(
        { error: "Invalid year, month or enabled" },
        { status: 400 }
      );
    }

    const existing = await prisma.lateFeeMonthConfig.findUnique({
      where: { year_month: { year, month } },
    });
    const row = await prisma.lateFeeMonthConfig.upsert({
      where: { year_month: { year, month } },
      update: { enabled },
      create: { year, month, enabled },
    });

    await createAuditLog({
      userId: user.id,
      action: "LATE_FEE_MONTH_TOGGLED",
      entity: "LateFeeMonthConfig",
      entityId: row.id,
      oldValues: { enabled: existing ? existing.enabled : false },
      newValues: { year, month, enabled },
      ipAddress: getIpAddress(req.headers),
      userAgent: getUserAgent(req.headers),
    });

    return NextResponse.json({
      data: { year: row.year, month: row.month, enabled: row.enabled },
    });
  } catch (error: any) {
    console.error("Error updating late fee config:", error);
    return NextResponse.json(
      { error: "Failed to update late fee config" },
      { status: 500 }
    );
  }
}
