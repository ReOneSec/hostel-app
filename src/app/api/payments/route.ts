import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import {
  uploadFile,
  validateMimeType,
  ALLOWED_IMAGE_TYPES,
  MAX_FILE_SIZE,
} from "@/lib/storage";
import { createAuditLog, getIpAddress, getUserAgent } from "@/lib/audit";
import { successResponse, errorResponse } from "@/lib/api-response";

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    const user = session?.user;
    
    if (!user || !["STUDENT", "MONTHLY_MANAGER", "HOSTEL_MANAGER"].includes(user.role)) {
      return errorResponse("Unauthorized", 403, "FORBIDDEN");
    }

    const contentType = req.headers.get("content-type") || "";
    let billId = "";
    let amount = "";
    let transactionId = "";
    let utrNumber = "";
    let paymentDate = "";
    let categories: any[] = ["ALL"];
    let proofFileUrl: string | null = null;
    let file: File | null = null;

    if (contentType.includes("application/json")) {
      const json = await req.json();
      billId = json.billId;
      amount = String(json.amount ?? "");
      transactionId = json.transactionId ?? "";
      utrNumber = json.utrNumber ?? "";
      paymentDate = json.paymentDate;
      if (Array.isArray(json.categories)) categories = json.categories;
      proofFileUrl = json.proofFileUrl || null;
    } else {
      const formData = await req.formData();
      file = formData.get("file") as File | null;
      billId = (formData.get("billId") as string) || "";
      amount = (formData.get("amount") as string) || "";
      transactionId = (formData.get("transactionId") as string) || "";
      utrNumber = (formData.get("utrNumber") as string) || "";
      paymentDate = (formData.get("paymentDate") as string) || "";
      proofFileUrl = (formData.get("proofFileUrl") as string) || null;
      const categoriesString = formData.get("categories") as string;
      if (categoriesString) {
        try {
          categories = JSON.parse(categoriesString);
        } catch {}
      }
    }

    if (!billId || !amount || !paymentDate || (!file && !proofFileUrl)) {
      return errorResponse("Missing required fields including proof image or proofFileUrl", 400, "VALIDATION_ERROR");
    }

    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return errorResponse("Invalid payment amount", 400, "VALIDATION_ERROR");
    }

    // Verify the bill belongs to the student
    const bill = await prisma.bill.findUnique({
      where: { id: billId }
    });

    if (!bill || bill.userId !== user.id) {
      return errorResponse("Invalid bill", 400, "VALIDATION_ERROR");
    }

    // Duplicate-payment guard: one payment in review at a time per bill,
    // no payment on a fully settled bill, and one bank transaction (UTR)
    // can be claimed only once by the same user. Placed here — after
    // ownership is proven, before any file upload — so a rejected
    // duplicate never uploads a proof image. REJECTED payments never
    // block (resubmission of a corrected proof must stay possible); an
    // APPROVED partial payment blocks only when the bill is fully
    // settled, so top-ups for the remainder stay legitimate.
    const existingPending = await prisma.payment.findFirst({
      where: { billId, status: "PENDING_REVIEW" },
    });
    if (existingPending) {
      return errorResponse(
        "Duplicate payment — a payment for this bill is already under review. Please wait for the manager to verify it.",
        409,
        "DUPLICATE_PAYMENT"
      );
    }

    if (bill.status === "PAID" || bill.paidAmount.toNumber() >= bill.totalAmount.toNumber()) {
      return errorResponse("This bill is already paid in full", 409, "BILL_ALREADY_PAID");
    }

    // Strict UTR check across ALL users: one bank transaction can be
    // claimed only once, by anyone. The same UTR submitted by a
    // different student is treated as a duplicate (fraud guard); the
    // other student's identity is never revealed in the message.
    // REJECTED records never block (corrected resubmission).
    const cleanUtr = typeof utrNumber === "string" ? utrNumber.trim() : "";
    if (cleanUtr) {
      const utrReuse = await prisma.payment.findFirst({
        where: {
          utrNumber: cleanUtr,
          status: { in: ["PENDING_REVIEW", "APPROVED"] },
        },
        orderBy: { submittedAt: "desc" },
        select: { amount: true, status: true, submittedAt: true, userId: true },
      });
      if (utrReuse) {
        return errorResponse(
          utrReuse.userId === user.id
            ? `Duplicate payment — UTR ${cleanUtr} was already submitted (₹${utrReuse.amount.toNumber().toLocaleString("en-IN")}, ${utrReuse.status === "APPROVED" ? "approved" : "under review"}). One bank transaction can be used only once.`
            : `Duplicate payment — UTR ${cleanUtr} was already submitted by another student. One bank transaction can be used only once. If this is your payment, contact the hostel manager.`,
          409,
          "DUPLICATE_UTR"
        );
      }
    }

    // Sequential-payment guard (2.0.26): a student must fully settle
    // earlier months before paying a later one — paying December while
    // October/November are still due is not allowed. Monthly bills only
    // (month >= 1, i.e. rent); month-0 bed/establishment-fee bills never
    // block and are never blocked by this rule. Split-bill shares are not
    // Bill rows and never reach here (they carry no billId). Placed here —
    // after ownership is proven, before any file upload — so a rejected
    // out-of-order payment never uploads a proof image. "Unpaid" is an
    // outstanding balance, not just status: a row whose status has not
    // flipped to PAID yet but whose paidAmount covers the total is
    // settled, and a PARTIALLY_PAID earlier month still blocks until it
    // is fully settled.
    if (bill.month >= 1) {
      const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
      const earlierBills = await prisma.bill.findMany({
        where: {
          userId: user.id,
          month: { gte: 1 },
          status: { in: ["GENERATED", "PARTIALLY_PAID", "OVERDUE"] },
          OR: [
            { year: { lt: bill.year } },
            { year: bill.year, month: { lt: bill.month } },
          ],
        },
        orderBy: [{ year: "asc" }, { month: "asc" }],
        select: { id: true, month: true, year: true, totalAmount: true, paidAmount: true },
      });
      // An earlier month whose balance is fully covered by a payment
      // under review (money sent, waiting approval) does not block the
      // next month — the student may submit it now. A partial pending
      // payment still blocks for the uncovered remainder.
      const pendingByBill = new Map<string, number>();
      if (earlierBills.length) {
        const pending = await prisma.payment.findMany({
          where: {
            billId: { in: earlierBills.map((b) => b.id) },
            status: "PENDING_REVIEW",
          },
          select: { billId: true, amount: true },
        });
        for (const p of pending) {
          pendingByBill.set(p.billId, (pendingByBill.get(p.billId) || 0) + p.amount.toNumber());
        }
      }
      const blocker = earlierBills.find(
        (b) => b.totalAmount.toNumber() - b.paidAmount.toNumber() - (pendingByBill.get(b.id) || 0) > 0
      );
      if (blocker) {
        const due = blocker.totalAmount.toNumber() - blocker.paidAmount.toNumber() - (pendingByBill.get(blocker.id) || 0);
        return errorResponse(
          `Pay ${MONTH_NAMES[blocker.month - 1]} ${blocker.year} first — ₹${due.toLocaleString("en-IN")} still due. You can't pay ${MONTH_NAMES[bill.month - 1]} ${bill.year} while an earlier month is unpaid.`,
          409,
          "EARLIER_BILL_UNPAID",
          {
            earlierBillId: blocker.id,
            earlierMonth: blocker.month,
            earlierYear: blocker.year,
            earlierMonthLabel: `${MONTH_NAMES[blocker.month - 1]} ${blocker.year}`,
            amountDue: due,
          }
        );
      }
    }

    // If file is provided, upload it
    if (file) {
      if (!validateMimeType(file.type, ALLOWED_IMAGE_TYPES)) {
        return errorResponse(
          "Invalid file type. Only JPG, PNG, and WebP images are allowed.",
          400,
          "VALIDATION_ERROR"
        );
      }

      if (file.size > MAX_FILE_SIZE) {
        return errorResponse("File size must be under 5MB", 400, "VALIDATION_ERROR");
      }

      const buffer = Buffer.from(await file.arrayBuffer());
      const ext = file.name.split(".").pop() ?? "jpg";
      const path = `${session.user.id}/bill_${billId}_${Date.now()}.${ext}`;

      try {
        const result = await uploadFile("payments", path, buffer, file.type);
        proofFileUrl = result.url;
      } catch {
        proofFileUrl = `/uploads/payments/${path}`;
        console.warn("[Payments] Storage upload fallback used");
      }
    }

    const payment = await prisma.payment.create({
      data: {
        billId,
        userId: user.id,
        amount: parsedAmount,
        transactionId: transactionId || null,
        utrNumber: utrNumber || null,
        proofFileUrl,
        paymentDate: new Date(paymentDate),
        categories: categories as any[],
        status: "PENDING_REVIEW"
      }
    });

    await createAuditLog({
      userId: session.user.id,
      action: "PAYMENT_UPLOADED",
      entity: "Payment",
      entityId: payment.id,
      newValues: {
        billId,
        amount: parsedAmount,
        proofFileUrl,
      },
      ipAddress: getIpAddress(req.headers),
      userAgent: getUserAgent(req.headers),
    });

    // Notify admins that a new payment is waiting for review: every
    // SUPER_ADMIN, plus the HOSTEL_MANAGER(s) assigned to this bill's
    // hostel — the same people who can verify it. Push + in-app
    // notification record. Failure-isolated: a notification problem must
    // never fail the student's payment submission.
    try {
      const [payer, superAdmins, managerAssignments] = await Promise.all([
        prisma.user.findUnique({
          where: { id: user.id },
          select: {
            username: true,
            studentProfile: { select: { fullName: true } },
          },
        }),
        prisma.user.findMany({
          where: { role: "SUPER_ADMIN", status: "ACTIVE" },
          select: { id: true },
        }),
        prisma.hostelManagerAssignment.findMany({
          where: {
            hostelId: bill.hostelId,
            isActive: true,
            user: { status: "ACTIVE" },
          },
          select: { userId: true },
        }),
      ]);

      const recipientIds = Array.from(
        new Set([
          ...superAdmins.map((a) => a.id),
          ...managerAssignments.map((m) => m.userId),
        ])
      ).filter((id) => id !== user.id);

      if (recipientIds.length > 0) {
        const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        const studentName =
          payer?.studentProfile?.fullName || payer?.username || "A student";
        const monthLabel =
          bill.month >= 1
            ? `${MONTH_NAMES[bill.month - 1]} ${bill.year}`
            : "hostel fee";
        const title = "New payment received";
        const message = `${studentName} submitted ₹${parsedAmount.toLocaleString("en-IN")} for ${monthLabel}${
          utrNumber ? ` (UTR ${utrNumber})` : ""
        }. Please review and approve.`;

        const { notify } = await import("@/lib/notify");
        for (const recipientId of recipientIds) {
          await notify({
            userId: recipientId,
            title,
            message,
            type: "PAYMENT_RECEIVED",
            data: {
              event: "PAYMENT_RECEIVED",
              route: "bill",
              billId,
              paymentId: payment.id,
            },
          });
        }
      }
    } catch (notifyErr) {
      console.error("[Payments] Failed to notify admins of new payment:", notifyErr);
    }

    return successResponse(payment, 201);
  } catch (error: any) {
    console.error("Error submitting payment:", error);
    return errorResponse("Failed to submit payment", 500, "INTERNAL");
  }
}

export async function GET(req: Request) {
  try {
    const session = await auth();
    const user = session?.user;
    
    if (!user || !["SUPER_ADMIN", "HOSTEL_MANAGER"].includes(user.role)) {
      return errorResponse("Unauthorized", 403, "FORBIDDEN");
    }

    const { searchParams } = new URL(req.url);
    const status = searchParams.get("status");
    const hostelId = searchParams.get("hostelId");

    const where: any = {};
    if (status) where.status = status;
    if (hostelId) {
      where.bill = {
        hostelId
      };
    }

    // For HOSTEL_MANAGER, restrict to their assigned hostels
    if (user.role === "HOSTEL_MANAGER") {
      const managerAssignments = await prisma.hostelManagerAssignment.findMany({
        where: { userId: user.id, isActive: true }
      });
      const assignedHostelIds = managerAssignments.map(a => a.hostelId);
      
      where.bill = {
        ...where.bill,
        hostelId: { in: assignedHostelIds }
      };
    }

    const payments = await prisma.payment.findMany({
      where,
      include: {
        user: {
          select: { username: true, studentProfile: { select: { fullName: true } } }
        },
        bill: {
          select: { month: true, year: true, totalAmount: true, hostel: { select: { name: true } } }
        }
      },
      orderBy: { submittedAt: "desc" }
    });

    return successResponse(payments);
  } catch (error: any) {
    console.error("Error fetching payments:", error);
    return errorResponse("Failed to fetch payments", 500, "INTERNAL");
  }
}

