import { NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse } from "@/lib/api-response";
import { createAuditLog, getIpAddress, getUserAgent } from "@/lib/audit";

// Admin edit of a user's personal (StudentProfile) information.
// SUPER_ADMIN can edit anyone; HOSTEL_MANAGER only students in their
// assigned hostels (same scope as GET /users/[id]). Partial update:
// only the fields sent are changed. Sending an empty string clears a
// nullable field; parentMobile is required by the schema and can never
// be cleared.
const EDITABLE_FIELDS = [
  "fullName",
  "fatherName",
  "motherName",
  "mobile",
  "parentMobile",
  "personalEmail",
  "dateOfBirth",
  "gender",
  "bloodGroup",
  "permanentAddress",
  "emergencyContact",
  "chronicIllnesses",
  "allergies",
  "regularMedications",
] as const;

const MOBILE_RE = /^[6-9]\d{9}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function PATCH(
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

    const { id } = await params;

    const target = await prisma.user.findUnique({
      where: { id },
      select: { id: true, studentProfile: true },
    });
    if (!target) {
      return errorResponse("User not found", 404);
    }

    if (session.user.role === "HOSTEL_MANAGER" && session.user.id !== id) {
      const managedHostels = await prisma.hostelManagerAssignment.findMany({
        where: { userId: session.user.id, isActive: true },
      });
      const managedHostelIds = managedHostels.map((h) => h.hostelId);
      const targetAssignments = await prisma.hostelAssignment.findMany({
        where: { userId: id, status: "ACTIVE" },
      });
      const hasOverlap = targetAssignments.some((a) =>
        managedHostelIds.includes(a.hostelId)
      );
      if (!hasOverlap) {
        return errorResponse("Forbidden: User not in your assigned hostels", 403);
      }
    }

    const body = await req.json();
    const changes: Record<string, any> = {};

    for (const field of EDITABLE_FIELDS) {
      if (!(field in body)) continue;
      const raw = body[field];
      if (raw !== null && typeof raw !== "string") {
        return errorResponse(`Invalid value for ${field}`, 400);
      }
      const value = typeof raw === "string" ? raw.trim() : null;

      if (!value) {
        // Empty clears the field — except parentMobile (schema-required).
        if (field === "parentMobile") {
          return errorResponse("Parent mobile cannot be empty", 400);
        }
        changes[field] = null;
        continue;
      }

      if ((field === "mobile" || field === "emergencyContact") && !MOBILE_RE.test(value)) {
        return errorResponse(
          field === "mobile"
            ? "Enter a valid 10-digit mobile number"
            : "Enter a valid 10-digit emergency contact number",
          400
        );
      }
      if (field === "parentMobile" && value.length < 10) {
        return errorResponse("Parent mobile must be at least 10 characters", 400);
      }
      if (field === "personalEmail" && !EMAIL_RE.test(value)) {
        return errorResponse("Enter a valid personal email", 400);
      }
      if (
        (field === "fullName" || field === "fatherName" || field === "motherName") &&
        value.length < 2
      ) {
        return errorResponse(`${field} is too short`, 400);
      }
      if (field === "dateOfBirth") {
        const dob = new Date(value);
        if (isNaN(dob.getTime())) {
          return errorResponse("Enter a valid date of birth", 400);
        }
        changes[field] = dob;
        continue;
      }
      changes[field] = value;
    }

    if (Object.keys(changes).length === 0) {
      return errorResponse("No changes provided", 400);
    }

    const existing = target.studentProfile;
    if (!existing && !changes.parentMobile) {
      return errorResponse(
        "This user has no profile yet — parent mobile is required to create one",
        400
      );
    }

    const oldValues: Record<string, any> = {};
    for (const field of Object.keys(changes)) {
      oldValues[field] = existing ? (existing as any)[field] ?? null : null;
    }

    const profile = await prisma.studentProfile.upsert({
      where: { userId: id },
      update: changes,
      create: { userId: id, parentMobile: changes.parentMobile, ...changes },
    });

    await createAuditLog({
      userId: session.user.id,
      action: "PROFILE_UPDATED_BY_ADMIN",
      entity: "StudentProfile",
      entityId: profile.id,
      oldValues,
      newValues: changes,
      ipAddress: getIpAddress(req.headers),
      userAgent: getUserAgent(req.headers),
    });

    return successResponse(profile);
  } catch (error) {
    console.error("[Admin Profile Edit PATCH]", error);
    return errorResponse("Internal server error", 500);
  }
}
