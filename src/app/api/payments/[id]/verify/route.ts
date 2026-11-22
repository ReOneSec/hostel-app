import { prisma } from "@/lib/prisma";
import { revalidateTag } from "next/cache";
import { auth } from "@/lib/auth";
import { sendEmail, paymentStatusEmail } from "@/lib/email";
import { successResponse, errorResponse } from "@/lib/api-response";

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await auth();
    const user = session?.user;
    
    if (!user || !["SUPER_ADMIN", "HOSTEL_MANAGER"].includes(user.role)) {
      return errorResponse("Unauthorized", 403, "FORBIDDEN");
    }

    const resolvedParams = await params;
    const paymentId = resolvedParams.id;
    const body = await req.json();
    const { status, rejectionReason } = body; // status: "APPROVED" | "REJECTED"

    if (!status || !["APPROVED", "REJECTED"].includes(status)) {
      return errorResponse("Invalid status", 400, "VALIDATION_ERROR");
    }

    const payment = await prisma.payment.findUnique({
      where: { id: paymentId },
      include: { 
        bill: true,
        user: {
          include: { studentProfile: true }
        }
      }
    });

    if (!payment) {
      return errorResponse("Payment not found", 404, "NOT_FOUND");
    }

    if (payment.status !== "PENDING_REVIEW") {
      return errorResponse("Payment has already been processed", 400, "CONFLICT");
    }

    // Process the payment inside a transaction
    const updatedPayment = await prisma.$transaction(async (tx) => {
      // 1. Update Payment status
      const updated = await tx.payment.update({
        where: { id: paymentId },
        data: {
          status,
          rejectionReason: status === "REJECTED" ? rejectionReason : null,
          verifiedBy: user.id,
          verifiedAt: new Date()
        }
      });

      // 2. If APPROVED, update the Bill paidAmount and status
      if (status === "APPROVED") {
        const bill = payment.bill;
        const newPaidAmount = bill.paidAmount.toNumber() + payment.amount.toNumber();
        const totalAmount = bill.totalAmount.toNumber();

        let newBillStatus = bill.status;
        if (newPaidAmount >= totalAmount) {
          newBillStatus = "PAID";
        } else if (newPaidAmount > 0) {
          newBillStatus = "PARTIALLY_PAID";
        }

        await tx.bill.update({
          where: { id: bill.id },
          data: {
            paidAmount: newPaidAmount,
            status: newBillStatus
          }
        });
      }

      return updated;
    });

    await prisma.auditLog.create({
      data: {
        userId: user.id,
        action: `PAYMENT_${status}`,
        entity: "Payment",
        entityId: paymentId,
        newValues: { status, rejectionReason }
      }
    });

    const bill = payment.bill;
    const newPaidAmount = bill.paidAmount.toNumber() + payment.amount.toNumber();
    const totalAmount = bill.totalAmount.toNumber();
    const remainingBalance = totalAmount - newPaidAmount;
    const lateFeeDue = Number(bill.lateFee || 0);
    const hasUnpaidLateFee = status === "APPROVED" && lateFeeDue > 0 && remainingBalance > 0;

    // Send email notification
    const studentName = payment.user.studentProfile?.fullName || payment.user.username;
    await sendEmail({
      to: payment.user.email,
      subject: `Payment ${status === "APPROVED" ? "Approved" : "Rejected"} - Mirror Hostels`,
      html: paymentStatusEmail(
        studentName,
        status as "APPROVED" | "REJECTED",
        payment.amount.toString(),
        rejectionReason,
        hasUnpaidLateFee ? lateFeeDue : undefined
      ),
      userId: payment.user.id,
      type: "PAYMENT_STATUS",
    });

    // Create System Announcement Notice
    try {
      const { createSystemNotice } = await import("@/lib/services/announcements");
      if (status === "APPROVED") {
        await createSystemNotice({
          targetUserId: payment.user.id,
          title: "Payment approved",
          body: `Your payment of Rs. ${payment.amount} was approved.`,
          eventKey: `payment-approved-${paymentId}`,
          dedupKey: `payment-approved:${paymentId}`,
        });

        if (hasUnpaidLateFee) {
          await createSystemNotice({
            targetUserId: payment.user.id,
            title: "Late fee still due",
            body: `Your payment of Rs. ${payment.amount} was approved. Late fee of Rs. ${lateFeeDue} is still due — please pay the remaining Rs. ${remainingBalance} soon to stop further late fees.`,
            eventKey: `late-fee-due-${paymentId}`,
            dedupKey: `late-fee-due:${paymentId}`,
          });
        }
      } else {
        await createSystemNotice({
          targetUserId: payment.user.id,
          title: "Payment needs attention",
          body: `Your payment of Rs. ${payment.amount} was rejected. Reason: ${rejectionReason || "Verification failed"}.`,
          eventKey: `payment-rejected-${paymentId}`,
          dedupKey: `payment-rejected:${paymentId}`,
        });
      }
    } catch (noticeErr) {
      console.error("[System Notice] Failed to create payment status announcement:", noticeErr);
    }

    try {
      revalidateTag("dashboard-stats", "max");
      revalidateTag("report-payments", "max");
    } catch {}

    return successResponse(updatedPayment);
  } catch (error: any) {
    console.error("Error verifying payment:", error);
    return errorResponse("Failed to verify payment", 500, "INTERNAL");
  }
}

