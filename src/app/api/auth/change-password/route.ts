import { NextRequest } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse } from "@/lib/api-response";
import { createAuditLog, getIpAddress, getUserAgent } from "@/lib/audit";
import { checkRateLimit } from "@/lib/rate-limit";
import { z } from "zod";

const changeSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8, "New password must be at least 8 characters"),
});

// POST /api/auth/change-password — logged-in user changes own password.
// Current password is verified against Supabase Auth before the change;
// the new password is set through the admin client (same mechanism as the
// admin reset-password route).
export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return errorResponse("Unauthorized", 403);
    }

    const rateCheck = checkRateLimit(session.user.id, "password_change");
    if (!rateCheck.success) {
      const res = errorResponse("Too many attempts. Please try again later.", 429, "RATE_LIMITED");
      res.headers.set("Retry-After", String(rateCheck.retryAfter));
      return res;
    }

    const body = await req.json().catch(() => null);
    const parseResult = changeSchema.safeParse(body);
    if (!parseResult.success) {
      return errorResponse(
        parseResult.error.issues.map((e) => e.message).join(", "),
        400,
        "VALIDATION_ERROR"
      );
    }
    const { currentPassword, newPassword } = parseResult.data;
    if (currentPassword === newPassword) {
      return errorResponse("New password must be different from the current password", 400, "VALIDATION_ERROR");
    }

    const email = session.user.email;
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !supabaseAnonKey) {
      return errorResponse("Authentication service is unavailable", 500, "INTERNAL");
    }

    // Verify the current password.
    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { error: verifyError } = await supabase.auth.signInWithPassword({
      email,
      password: currentPassword,
    });
    if (verifyError) {
      return errorResponse("Current password is incorrect", 401, "UNAUTHORIZED");
    }

    // Set the new password via the admin client.
    const { createAdminClient } = await import("@/utils/supabase/admin");
    const supabaseAdmin = createAdminClient();
    const { data: usersData, error: lookupError } =
      await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1000 });
    if (lookupError) {
      return errorResponse("Failed to connect to authentication system", 500);
    }
    const authUser = usersData.users.find((u) => u.email === email);
    if (!authUser) {
      return errorResponse("User exists in local database but not in authentication system", 404);
    }
    const { error: updateError } = await supabaseAdmin.auth.admin.updateUserById(authUser.id, {
      password: newPassword,
    });
    if (updateError) {
      return errorResponse("Failed to update password in authentication system", 500);
    }

    await createAuditLog({
      userId: session.user.id,
      action: "PASSWORD_CHANGED",
      entity: "User",
      entityId: session.user.id,
      ipAddress: getIpAddress(req.headers),
      userAgent: getUserAgent(req.headers),
    });

    return successResponse({ message: "Password changed successfully." });
  } catch (error) {
    console.error("[Change Password POST]", error);
    return errorResponse("Internal server error", 500);
  }
}
