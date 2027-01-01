import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse } from "@/lib/api-response";
import { createAuditLog, getIpAddress, getUserAgent } from "@/lib/audit";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { z } from "zod";

const recoverSchema = z.object({
  identifier: z.string().trim().min(1),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date of birth must be YYYY-MM-DD"),
  newPassword: z.string().min(8, "New password must be at least 8 characters"),
});

/** Same mobile normalization as the login route. */
function normalizeMobile(raw: string): string | null {
  let digits = raw.replace(/[\s\-()]/g, "");
  if (digits.startsWith("+91")) digits = digits.slice(3);
  else if (/^91\d{10}$/.test(digits)) digits = digits.slice(2);
  else if (/^0\d{10}$/.test(digits)) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

/**
 * Date-only DOB compare, timezone-safe: the stored value may be midnight
 * UTC or midnight IST depending on how it was saved, so accept the input
 * when it matches either the UTC calendar date or the Asia/Kolkata
 * calendar date of the stored timestamp.
 */
function dobMatches(stored: Date, input: string): boolean {
  const utc = stored.toISOString().slice(0, 10);
  const ist = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(stored);
  return input === utc || input === ist;
}

// POST /api/auth/recover-password — forgot-password recovery by DOB.
// Identifier is account email or mobile (student_profiles.mobile only,
// never parentMobile). Every failure — unknown identifier, ambiguous
// mobile, no DOB on file, DOB mismatch, inactive account — returns the
// same generic 401 so nothing about which field failed is revealed.
// Strictly rate limited (5/hour per IP+identifier) to blunt guessing.
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const parseResult = recoverSchema.safeParse(body);
    if (!parseResult.success) {
      return errorResponse(
        parseResult.error.issues.map((e) => e.message).join(", "),
        400,
        "VALIDATION_ERROR"
      );
    }
    const { identifier, dateOfBirth, newPassword } = parseResult.data;

    const clientIp = getClientIp(req);
    const rateCheck = checkRateLimit(
      `${clientIp}:${identifier.toLowerCase()}`,
      "password_recover"
    );
    if (!rateCheck.success) {
      const res = errorResponse("Too many attempts. Please try again later.", 429, "RATE_LIMITED");
      res.headers.set("Retry-After", String(rateCheck.retryAfter));
      return res;
    }

    const generic = () => errorResponse("Details do not match", 401, "UNAUTHORIZED");

    // Resolve the account + its profile DOB.
    let user: { id: string; email: string; status: string } | null = null;
    let storedDob: Date | null = null;

    if (identifier.includes("@")) {
      if (!z.string().email().safeParse(identifier).success) return generic();
      const found = await prisma.user.findUnique({
        where: { email: identifier },
        select: {
          id: true,
          email: true,
          status: true,
          studentProfile: { select: { dateOfBirth: true } },
        },
      });
      if (found) {
        user = found;
        storedDob = found.studentProfile?.dateOfBirth ?? null;
      }
    } else {
      const mobile = normalizeMobile(identifier);
      if (!mobile) return generic();
      const variants = [mobile, `+91${mobile}`, `91${mobile}`, `0${mobile}`];
      const profiles = await prisma.studentProfile.findMany({
        where: { mobile: { in: variants } },
        select: {
          userId: true,
          dateOfBirth: true,
          user: { select: { id: true, email: true, status: true } },
        },
      });
      const userIds = new Set(profiles.map((p) => p.userId));
      if (userIds.size !== 1) return generic();
      user = profiles[0].user;
      storedDob = profiles[0].dateOfBirth ?? null;
    }

    if (!user || user.status !== "ACTIVE" || !storedDob) return generic();
    if (!dobMatches(storedDob, dateOfBirth)) return generic();

    // DOB matched — set the new password via the admin client (same
    // mechanism as the admin reset-password route).
    const { createAdminClient } = await import("@/utils/supabase/admin");
    const supabaseAdmin = createAdminClient();
    const { data: usersData, error: lookupError } =
      await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1000 });
    if (lookupError) {
      return errorResponse("Failed to connect to authentication system", 500);
    }
    const authUser = usersData.users.find((u) => u.email === user!.email);
    if (!authUser) return generic();
    const { error: updateError } = await supabaseAdmin.auth.admin.updateUserById(authUser.id, {
      password: newPassword,
    });
    if (updateError) {
      return errorResponse("Failed to update password in authentication system", 500);
    }

    await createAuditLog({
      userId: user.id,
      action: "PASSWORD_RECOVERED_DOB",
      entity: "User",
      entityId: user.id,
      newValues: { method: "date_of_birth" },
      ipAddress: getIpAddress(req.headers),
      userAgent: getUserAgent(req.headers),
    });

    return successResponse({ message: "Password reset successfully. You can now sign in with your new password." });
  } catch (error) {
    console.error("[Recover Password POST]", error);
    return errorResponse("Internal server error", 500);
  }
}
