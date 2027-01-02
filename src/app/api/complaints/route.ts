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
import {
  uploadFile,
  validateMimeType,
  ALLOWED_IMAGE_TYPES,
  MAX_FILE_SIZE,
} from "@/lib/storage";

const CATEGORIES = ["ELECTRICAL", "PLUMBING", "CLEANING", "OTHER"] as const;
const STATUSES = ["SUBMITTED", "IN_PROGRESS", "RESOLVED", "REJECTED"] as const;

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return errorResponse("Unauthorized", 401);
    const { id: userId, role } = session.user;

    const sp = req.nextUrl.searchParams;
    const hostelId = sp.get("hostelId") || undefined;
    const statusParam = sp.get("status") || undefined;
    if (statusParam && !(STATUSES as readonly string[]).includes(statusParam)) {
      return errorResponse("Invalid status", 400, "VALIDATION_ERROR");
    }
    const limit = Math.min(
      Math.max(parseInt(sp.get("limit") ?? "50", 10) || 50, 1),
      100
    );

    const where: Record<string, unknown> = {};
    if (statusParam) where.status = statusParam;

    if (role === "STUDENT") {
      where.userId = userId;
      if (hostelId) where.hostelId = hostelId;
    } else if (
      role === "SUPER_ADMIN" ||
      role === "HOSTEL_MANAGER" ||
      role === "MONTHLY_MANAGER"
    ) {
      const scope = await staffComplaintHostelIds(userId, role);
      if (scope !== null) {
        if (hostelId && !scope.includes(hostelId)) {
          return errorResponse("Forbidden", 403, "FORBIDDEN");
        }
        where.hostelId = hostelId ?? { in: scope };
      } else if (hostelId) {
        where.hostelId = hostelId;
      }
    } else {
      return errorResponse("Forbidden", 403, "FORBIDDEN");
    }

    const complaints = await prisma.complaint.findMany({
      where,
      include: complaintInclude,
      orderBy: { createdAt: "desc" },
      take: limit,
    });
    return successResponse(complaints);
  } catch (error) {
    const notReady = complaintsNotReady(error);
    if (notReady) return notReady;
    console.error("[Complaints GET]", error);
    return errorResponse("Internal server error", 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return errorResponse("Unauthorized", 401);
    if (session.user.role !== "STUDENT") {
      return errorResponse("Only students can report an issue", 403, "FORBIDDEN");
    }
    const userId = session.user.id;

    const form = await req.formData().catch(() => null);
    if (!form) return errorResponse("Invalid form data", 400, "VALIDATION_ERROR");
    const category = String(form.get("category") || "").toUpperCase();
    const description = String(form.get("description") || "").trim();
    if (!(CATEGORIES as readonly string[]).includes(category)) {
      return errorResponse("Invalid category", 400, "VALIDATION_ERROR");
    }
    if (description.length < 10 || description.length > 2000) {
      return errorResponse(
        "Description must be 10-2000 characters",
        400,
        "VALIDATION_ERROR"
      );
    }

    // Hostel is derived from the student's active assignment — a
    // client-sent hostelId is never trusted.
    const assignment = await prisma.hostelAssignment.findFirst({
      where: { userId, status: "ACTIVE", leftAt: null },
      orderBy: { assignedAt: "desc" },
      select: { hostelId: true },
    });
    if (!assignment) {
      return errorResponse("No active hostel assignment", 400, "VALIDATION_ERROR");
    }

    let photoUrl: string | null = null;
    const photo = form.get("photo");
    if (photo && typeof photo !== "string" && photo.size > 0) {
      if (!validateMimeType(photo.type, ALLOWED_IMAGE_TYPES)) {
        return errorResponse("Photo must be a JPG, PNG or WebP image", 400, "VALIDATION_ERROR");
      }
      if (photo.size > MAX_FILE_SIZE) {
        return errorResponse("Photo must be under 5 MB", 400, "VALIDATION_ERROR");
      }
      const ext = (photo.name.split(".").pop() || "jpg").toLowerCase();
      const buffer = Buffer.from(await photo.arrayBuffer());
      // No dedicated "complaints" storage bucket exists; reuse the
      // documents bucket under a complaints/ prefix.
      const uploaded = await uploadFile(
        "documents",
        `complaints/${userId}/complaint_${Date.now()}.${ext}`,
        buffer,
        photo.type
      );
      photoUrl = uploaded.url;
    }

    const complaint = await prisma.complaint.create({
      data: {
        userId,
        hostelId: assignment.hostelId,
        category: category as (typeof CATEGORIES)[number],
        description,
        photoUrl,
        status: "SUBMITTED",
      },
      include: complaintInclude,
    });

    await createAuditLog({
      userId,
      action: "COMPLAINT_CREATED",
      entity: "Complaint",
      entityId: complaint.id,
      newValues: { category, hostelId: assignment.hostelId },
      ipAddress: getIpAddress(req.headers),
      userAgent: getUserAgent(req.headers),
    });

    return successResponse(complaint, 201);
  } catch (error) {
    const notReady = complaintsNotReady(error);
    if (notReady) return notReady;
    console.error("[Complaints POST]", error);
    return errorResponse("Internal server error", 500);
  }
}
