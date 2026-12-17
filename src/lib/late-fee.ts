import { prisma } from "@/lib/prisma";

export const LATE_FEE_PER_DAY = 10;

interface LateFeeCandidate {
  billId: string;
  userId: string;
  daysLate: number;
  feeToAdd: number;
  targetLateFee: number;
  newTotal: number;
}

/**
 * Calculates and applies late fees to all overdue bills.
 * Refactored into three ordered stages:
 * 1. Calculate each overdue bill's new target and collect only bills where targetLateFee > currentLateFee.
 * 2. Commit the LateFeeRecord and bill total updates in the transaction.
 * 3. After commit, notify each affected student with the amount added and new total.
 * 
 * Can be run safely multiple times a day (idempotent).
 * 
 * @returns Number of bills that received new late fees
 */
export async function calculateLateFees(): Promise<number> {
  const today = new Date();

  // Per-month late-fee toggle: a missing row means DISABLED — a new month
  // starts with the late fee OFF until an admin turns it on for that month.
  const cfg = await prisma.lateFeeMonthConfig.findUnique({
    where: { year_month: { year: today.getFullYear(), month: today.getMonth() + 1 } },
  });
  const lateFeeOn = cfg?.enabled === true;

  // Find all unpaid bills that are past their due date
  const overdueBills = await prisma.bill.findMany({
    where: {
      status: { in: ["GENERATED", "PARTIALLY_PAID", "OVERDUE"] },
      dueDate: { lt: today },
    },
    include: {
      lateFeeRecords: true,
    },
  });

  // Disabled month: charge nothing and flip no status, but STILL send the
  // daily overdue reminder (notice + push) — turning the late fee off must
  // not silence due reminders. Forgive the day's accrual into
  // lateFeeWaived so these days are never charged retroactively if the
  // month is re-enabled later.
  if (!lateFeeOn) {
    const forgiven: { billId: string; userId: string; daysLate: number; accrual: number }[] = [];
    const reminders: {
      billId: string;
      userId: string;
      daysLate: number;
      balance: number;
      month: number;
      year: number;
    }[] = [];

    for (const bill of overdueBills) {
      const diffTime = today.getTime() - bill.dueDate.getTime();
      const daysLate = Math.floor(diffTime / (1000 * 60 * 60 * 24));

      if (daysLate <= 0) continue;

      const totalAmount =
        typeof bill.totalAmount === "number"
          ? bill.totalAmount
          : typeof bill.totalAmount?.toNumber === "function"
          ? bill.totalAmount.toNumber()
          : Number(bill.totalAmount || 0);
      const paidAmount =
        typeof bill.paidAmount === "number"
          ? bill.paidAmount
          : typeof bill.paidAmount?.toNumber === "function"
          ? bill.paidAmount.toNumber()
          : Number(bill.paidAmount || 0);
      const balance = totalAmount - paidAmount;

      if (balance > 0) {
        reminders.push({
          billId: bill.id,
          userId: bill.userId,
          daysLate,
          balance,
          month: bill.month,
          year: bill.year,
        });
      }

      const waivedSoFar =
        typeof bill.lateFeeWaived === "number"
          ? bill.lateFeeWaived
          : Number(bill.lateFeeWaived || 0);
      const currentLateFee =
        typeof bill.lateFee === "number"
          ? bill.lateFee
          : typeof bill.lateFee?.toNumber === "function"
          ? bill.lateFee.toNumber()
          : Number(bill.lateFee || 0);
      const accrual = Math.max(0, daysLate * LATE_FEE_PER_DAY - waivedSoFar - currentLateFee);

      if (accrual > 0) {
        forgiven.push({ billId: bill.id, userId: bill.userId, daysLate, accrual });
      }
    }

    if (forgiven.length > 0) {
      const forgiveOps = forgiven.flatMap((f) => [
        prisma.lateFeeRecord.create({
          data: {
            billId: f.billId,
            userId: f.userId,
            daysLate: f.daysLate,
            amount: -f.accrual,
          },
        }),
        prisma.bill.update({
          where: { id: f.billId },
          data: { lateFeeWaived: { increment: f.accrual } },
        }),
      ]);
      await prisma.$transaction(forgiveOps);
    }

    // Overdue reminders, once per bill per day. The daily dedupKey makes a
    // same-day re-run a no-op: if today's reminder notice already exists,
    // skip both the notice and the push.
    const MONTH_NAMES = [
      "January", "February", "March", "April", "May", "June",
      "July", "August", "September", "October", "November", "December",
    ];
    const dateStr = today.toISOString().slice(0, 10);

    for (const reminder of reminders) {
      const dedupKey = `system:bill-overdue-reminder:${reminder.billId}:${dateStr}`;

      try {
        const existing = await prisma.announcement.findUnique({
          where: { idempotencyKey: dedupKey },
        });
        if (existing) continue;
      } catch (err) {
        console.error("[LateFee] Failed to check overdue reminder dedup:", err);
        continue;
      }

      const label =
        reminder.month >= 1
          ? `${MONTH_NAMES[reminder.month - 1]} ${reminder.year} hostel`
          : "hostel fee";
      const body = `Your ${label} bill is overdue by ${reminder.daysLate} ${
        reminder.daysLate === 1 ? "day" : "days"
      }. Rs. ${reminder.balance.toFixed(0)} is still due. Please pay at the earliest.`;

      // In-app system notice
      try {
        const { createSystemNotice } = await import("@/lib/services/announcements");
        await createSystemNotice({
          targetUserId: reminder.userId,
          title: "Bill overdue",
          body,
          eventKey: `bill-overdue-${reminder.billId}`,
          dedupKey,
        });
      } catch (err) {
        console.error("[System Notice] Failed to create overdue reminder:", err);
      }

      // Push notification (HTTP v1) + in-app notification record
      try {
        const { notify } = await import("@/lib/notify");
        await notify({
          userId: reminder.userId,
          title: "Bill overdue",
          message: body,
          type: "BILL_OVERDUE",
          data: {
            event: "BILL_OVERDUE",
            route: "bill",
            billId: reminder.billId,
          },
        });
      } catch (pushErr) {
        console.error("[LateFee] Failed to send overdue reminder push:", pushErr);
      }
    }

    return 0;
  }

  // Stage 1: Calculate target and collect candidates where targetLateFee > currentLateFee
  const candidates: LateFeeCandidate[] = [];

  for (const bill of overdueBills) {
    const diffTime = today.getTime() - bill.dueDate.getTime();
    const daysLate = Math.floor(diffTime / (1000 * 60 * 60 * 24));

    if (daysLate <= 0) continue;

    const waivedSoFar =
      typeof bill.lateFeeWaived === "number"
        ? bill.lateFeeWaived
        : Number(bill.lateFeeWaived || 0);
    const targetLateFee = Math.max(0, daysLate * LATE_FEE_PER_DAY - waivedSoFar);
    const currentLateFee =
      typeof bill.lateFee === "number"
        ? bill.lateFee
        : typeof bill.lateFee?.toNumber === "function"
        ? bill.lateFee.toNumber()
        : Number(bill.lateFee || 0);

    if (targetLateFee > currentLateFee) {
      const feeToAdd = targetLateFee - currentLateFee;
      const currentTotal =
        typeof bill.totalAmount === "number"
          ? bill.totalAmount
          : typeof bill.totalAmount?.toNumber === "function"
          ? bill.totalAmount.toNumber()
          : Number(bill.totalAmount || 0);
      const newTotal = currentTotal + feeToAdd;

      candidates.push({
        billId: bill.id,
        userId: bill.userId,
        daysLate,
        feeToAdd,
        targetLateFee,
        newTotal,
      });
    }
  }

  if (candidates.length === 0) {
    return 0;
  }

  // Stage 2: Commit transaction with LateFeeRecord and bill total updates
  const transactionOperations = candidates.flatMap((candidate) => [
    prisma.lateFeeRecord.create({
      data: {
        billId: candidate.billId,
        userId: candidate.userId,
        daysLate: candidate.daysLate,
        amount: candidate.feeToAdd,
      },
    }),
    prisma.bill.update({
      where: { id: candidate.billId },
      data: {
        lateFee: candidate.targetLateFee,
        totalAmount: { increment: candidate.feeToAdd },
        status: "OVERDUE",
      },
    }),
  ]);

  await prisma.$transaction(transactionOperations);

  // Stage 3: After commit, notify each affected student with amount added and new total
  for (const candidate of candidates) {
    // In-app system notice
    try {
      const { createSystemNotice } = await import("@/lib/services/announcements");
      await createSystemNotice({
        targetUserId: candidate.userId,
        title: "Bill overdue",
        body: `Your hostel bill is overdue by ${candidate.daysLate} ${
          candidate.daysLate === 1 ? "day" : "days"
        }. Late fees of Rs. ${candidate.feeToAdd.toFixed(0)} have been applied. Please pay immediately.`,
        eventKey: `bill-overdue-${candidate.billId}`,
        dedupKey: `system:bill-overdue:${candidate.billId}:${candidate.targetLateFee}`,
      });
    } catch (err) {
      console.error("[System Notice] Failed to create overdue announcement:", err);
    }

    // Push notification (HTTP v1)
    try {
      const { notifyLateFeeAdded } = await import("@/lib/notify");
      await notifyLateFeeAdded({
        billId: candidate.billId,
        userId: candidate.userId,
        amountAdded: candidate.feeToAdd,
        newTotal: candidate.newTotal,
      });
    } catch (pushErr) {
      console.error("[LateFee] Failed to send late fee push notification:", pushErr);
    }
  }

  // Audit log
  try {
    const admin = await prisma.user.findFirst({ where: { role: "SUPER_ADMIN" } });
    const auditUserId = admin ? admin.id : "";

    if (auditUserId !== "") {
      await prisma.auditLog.create({
        data: {
          userId: auditUserId,
          action: "CALCULATE_LATE_FEES",
          entity: "Bill",
          newValues: { updatedCount: candidates.length, timestamp: today.toISOString() },
        },
      });
    }
  } catch (auditErr) {
    console.error("[LateFee Audit Error]", auditErr);
  }

  return candidates.length;
}
