import { NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse } from "@/lib/api-response";
import { createAuditLog, getIpAddress, getUserAgent } from "@/lib/audit";
import { z } from "zod";

const removeSchema = z.object({
  reason: z.string().max(500).optional(),
});

// Remove a student from their hostel WITHOUT deactivating the account:
// closes the active hostel/room/bed assignments (freeing the bed) and
// records a LEFT lifecycle event. User status, bills, payments and
// rent configs are untouched — past dues remain payable, and monthly
// bill generation (which needs an active assignment) stops.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await auth();
    if (
      !session?.user?.id ||
      (session.user.role !== "SUPER_ADMIN" && session.user.role !== "HOSTEL_MANAGER")
    ) {
      return errorResponse("Unauthorized", 403);
    }

    const { id: userId } = await params;
    const body = await req.json().catch(() => ({}));
    const data = removeSchema.parse(body ?? {});

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true },
    });
    if (!user || user.role !== "STUDENT") {
      return errorResponse("User not found or not a student", 404);
    }

    const activeHostelAssignment = await prisma.hostelAssignment.findFirst({
      where: { userId, status: "ACTIVE" },
    });
    if (!activeHostelAssignment) {
      return errorResponse("Student does not have an active hostel assignment", 400);
    }

    // HOSTEL_MANAGER scope: only students in a hostel they manage.
    if (session.user.role === "HOSTEL_MANAGER") {
      const managed = await prisma.hostelManagerAssignment.findFirst({
        where: {
          userId: session.user.id,
          hostelId: activeHostelAssignment.hostelId,
          isActive: true,
        },
        select: { id: true },
      });
      if (!managed) {
        return errorResponse("Access denied for this hostel", 403);
      }
    }

    const now = new Date();
    const reason = (data.reason || "").trim() || "Removed from hostel";

    await prisma.$transaction(async (tx) => {
      await tx.hostelAssignment.updateMany({
        where: { userId, status: "ACTIVE" },
        data: { status: "INACTIVE", leftAt: now },
      });
      await tx.roomAssignment.updateMany({
        where: { userId, status: "ACTIVE" },
        data: { status: "INACTIVE", leftAt: now },
      });
      await tx.bedAssignment.updateMany({
        where: { userId, status: "ACTIVE" },
        data: { status: "INACTIVE", leftAt: now },
      });
      await tx.lifecycleEvent.create({
        data: {
          userId,
          eventType: "LEFT",
          eventDate: now,
          hostelId: activeHostelAssignment.hostelId,
          recordedBy: session.user.id,
          notes: reason,
        },
      });
    });

    await createAuditLog({
      userId: session.user.id,
      action: "STUDENT_REMOVED_FROM_HOSTEL",
      entity: "User",
      entityId: userId,
      oldValues: { hostelId: activeHostelAssignment.hostelId },
      newValues: { hostelId: null, reason },
      ipAddress: getIpAddress(req.headers),
      userAgent: getUserAgent(req.headers),
    });

    return successResponse({
      removed: true,
      hostelId: activeHostelAssignment.hostelId,
      leftAt: now.toISOString(),
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return errorResponse(
        `Validation error: ${error.issues.map((e) => e.message).join(", ")}`,
        400
      );
    }
    console.error("[Remove From Hostel POST]", error);
    return errorResponse("Internal server error", 500);
  }
}
