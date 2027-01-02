import { NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse } from "@/lib/api-response";
import { createAuditLog, getIpAddress, getUserAgent } from "@/lib/audit";
import {
  complaintsNotReady,
  complaintInclude,
  staffComplaintHostelIds,
} from "@/lib/complaints";

const STATUSES = ["SUBMITTED", "IN_PROGRESS", "RESOLVED", "REJECTED"] as const;

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.id) return errorResponse("Unauthorized", 401);
    const { id: userId, role } = session.user;
    if (
      role !== "SUPER_ADMIN" &&
      role !== "HOSTEL_MANAGER" &&
      role !== "MONTHLY_MANAGER"
    ) {
      return errorResponse("Forbidden", 403, "FORBIDDEN");
    }

    const { id } = await params;
    const body = await req.json().catch(() => null);
    const status = String(body?.status || "").toUpperCase();
    if (!(STATUSES as readonly string[]).includes(status)) {
      return errorResponse("Invalid status", 400, "VALIDATION_ERROR");
    }
    const hasRemark = body && Object.prototype.hasOwnProperty.call(body, "remark");
    const remark = hasRemark ? String(body.remark ?? "").trim() : undefined;
    if (remark !== undefined && remark.length > 500) {
      return errorResponse("Remark must be at most 500 characters", 400, "VALIDATION_ERROR");
    }

    const existing = await prisma.complaint.findUnique({
      where: { id },
      select: { id: true, hostelId: true, status: true },
    });
    if (!existing) return errorResponse("Complaint not found", 404);

    const scope = await staffComplaintHostelIds(userId, role);
    if (scope !== null && !scope.includes(existing.hostelId)) {
      return errorResponse("Forbidden", 403, "FORBIDDEN");
    }
    if (existing.status === "RESOLVED" || existing.status === "REJECTED") {
      return errorResponse("Complaint is already closed", 400, "VALIDATION_ERROR");
    }
    if (existing.status === status) {
      return errorResponse("Complaint already has this status", 400, "VALIDATION_ERROR");
    }

    const complaint = await prisma.complaint.update({
      where: { id },
      data: {
        status: status as (typeof STATUSES)[number],
        ...(remark !== undefined ? { remark: remark || null } : {}),
      },
      include: complaintInclude,
    });

    await createAuditLog({
      userId,
      action: "COMPLAINT_STATUS_UPDATED",
      entity: "Complaint",
      entityId: id,
      oldValues: { status: existing.status },
      newValues: { status, ...(remark !== undefined ? { remark } : {}) },
      ipAddress: getIpAddress(req.headers),
      userAgent: getUserAgent(req.headers),
    });

    return successResponse(complaint);
  } catch (error) {
    const notReady = complaintsNotReady(error);
    if (notReady) return notReady;
    console.error("[Complaints PATCH]", error);
    return errorResponse("Internal server error", 500);
  }
}
