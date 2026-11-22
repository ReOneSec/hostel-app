import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { createAuditLog, getIpAddress, getUserAgent } from "@/lib/audit";

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await auth();
    const user = session?.user;
    if (!user || (user.role !== "SUPER_ADMIN" && user.role !== "HOSTEL_MANAGER")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const resolvedParams = await params;
    const { id } = resolvedParams;
    const body = await req.json();
    const { status, waiveLateFee } = body;

    const wantWaive = waiveLateFee === true;
    if (!wantWaive) {
      if (!status || !["GENERATED", "PAID", "PARTIALLY_PAID", "OVERDUE"].includes(status)) {
        return NextResponse.json({ error: "Invalid status" }, { status: 400 });
      }
    } else if (status && !["GENERATED", "PAID", "PARTIALLY_PAID", "OVERDUE"].includes(status)) {
      return NextResponse.json({ error: "Invalid status" }, { status: 400 });
    }

    const existingBill = await prisma.bill.findUnique({ where: { id } });
    if (!existingBill) {
      return NextResponse.json({ error: "Bill not found" }, { status: 404 });
    }

    const currentLateFee = Number(existingBill.lateFee || 0);
    if (wantWaive && currentLateFee <= 0) {
      return NextResponse.json({ error: "No late fee to waive" }, { status: 400 });
    }

    const waived = wantWaive ? currentLateFee : 0;
    const newLateFee = currentLateFee - waived;                       // 0 when waiving
    const newLateFeeWaived = Number(existingBill.lateFeeWaived || 0) + waived;
    const newTotal = Number(existingBill.totalAmount) - waived;
    const newStatus = status ?? existingBill.status;

    // Waiver BEFORE the status-driven paidAmount adjustment, so
    // PAID-after-waive settles at the REDUCED total.
    let newPaidAmount = Number(existingBill.paidAmount);
    if (newStatus === "PAID") newPaidAmount = newTotal;
    else if (newStatus === "GENERATED") newPaidAmount = 0;
    newPaidAmount = Math.min(newPaidAmount, newTotal); // clamp (§1)

    const bill = await prisma.$transaction(async (tx) => {
      const updated = await tx.bill.update({
        where: { id },
        data: {
          status: newStatus,
          lateFee: newLateFee,
          lateFeeWaived: newLateFeeWaived,
          totalAmount: newTotal,
          paidAmount: newPaidAmount,
        },
      });
      if (wantWaive) {
        // Negative-amount history row (§1). daysLate is informational here.
        const daysLate = Math.max(0, Math.floor(
          (Date.now() - new Date(existingBill.dueDate).getTime()) / 86400000));
        await tx.lateFeeRecord.create({
          data: { billId: id, userId: existingBill.userId, daysLate, amount: -waived },
        });
      }
      return updated;
    });

    if (wantWaive) {
      await createAuditLog({
        userId: user.id,
        action: "LATE_FEE_WAIVED",
        entity: "Bill",
        entityId: bill.id,
        oldValues: {
          lateFee: existingBill.lateFee,
          totalAmount: existingBill.totalAmount,
          lateFeeWaived: existingBill.lateFeeWaived,
        },
        newValues: {
          lateFee: bill.lateFee,
          totalAmount: bill.totalAmount,
          lateFeeWaived: bill.lateFeeWaived,
        },
        ipAddress: getIpAddress(req.headers),
        userAgent: getUserAgent(req.headers),
      });
    }
    if (newStatus !== existingBill.status) {
      // Keep the existing BILL_STATUS_UPDATED entry, unchanged in shape,
      // whenever the status actually moved (including combined waive+status).
      await createAuditLog({
        userId: user.id,
        action: "BILL_STATUS_UPDATED",
        entity: "Bill",
        entityId: bill.id,
        oldValues: { status: existingBill.status, paidAmount: existingBill.paidAmount },
        newValues: { status: bill.status, paidAmount: bill.paidAmount },
        ipAddress: getIpAddress(req.headers),
        userAgent: getUserAgent(req.headers),
      });
    }

    return NextResponse.json({ data: bill });
  } catch (error: any) {
    console.error("Error updating bill status:", error);
    return NextResponse.json(
      { error: "Failed to update bill status" },
      { status: 500 }
    );
  }
}
