import { prisma } from "@/lib/prisma";
import { errorResponse } from "@/lib/api-response";

// Maintenance & Complaints (spec: MAINTENANCE_COMPLAINTS_SPEC.md, deployed
// 2.0.50). Until the guarded migration SQL creates the "complaints" table,
// Prisma throws P2021/P2022 — answer a clean 503 so the app can show an
// honest "being set up" message instead of a raw 500.
export function complaintsNotReady(error: unknown) {
  const code = (error as { code?: string })?.code;
  if (code === "P2021" || code === "P2022") {
    return errorResponse(
      "Complaints are being set up — please try again shortly.",
      503,
      "COMPLAINTS_NOT_READY"
    );
  }
  return null;
}

const CATEGORIES = ["ELECTRICAL", "PLUMBING", "CLEANING", "OTHER"] as const;
const STATUSES = ["SUBMITTED", "IN_PROGRESS", "RESOLVED", "REJECTED"] as const;

export const complaintInclude = {
  user: {
    select: {
      username: true,
      studentProfile: { select: { fullName: true } },
    },
  },
  hostel: { select: { name: true } },
} as const;

// Hostels a staff member may see/act on. null = unrestricted (SUPER_ADMIN).
export async function staffComplaintHostelIds(
  userId: string,
  role: string
): Promise<string[] | null> {
  if (role === "SUPER_ADMIN") return null;
  if (role === "HOSTEL_MANAGER") {
    const rows = await prisma.hostelManagerAssignment.findMany({
      where: { userId, isActive: true },
      select: { hostelId: true },
    });
    return rows.map((r) => r.hostelId);
  }
  if (role === "MONTHLY_MANAGER") {
    const now = new Date();
    const rows = await prisma.monthlyManagerSession.findMany({
      where: {
        userId,
        isActive: true,
        month: now.getMonth() + 1,
        year: now.getFullYear(),
      },
      select: { hostelId: true },
    });
    return rows.map((r) => r.hostelId);
  }
  return [];
}

