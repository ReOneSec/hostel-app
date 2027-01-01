import { NextRequest } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { prisma } from "@/lib/prisma";
import { successResponse, errorResponse } from "@/lib/api-response";
import { z } from "zod";

import { checkRateLimit, getClientIp } from "@/lib/rate-limit";

// Accept the new { identifier, password } (email OR mobile number) and keep
// accepting legacy { email, password } so the website and old app bundles
// keep working unchanged.
const loginSchema = z.object({
  identifier: z.string().trim().min(1).optional(),
  email: z.string().trim().min(1).optional(),
  password: z.string().min(1, "Password is required"),
}).refine((v) => Boolean(v.identifier || v.email), {
  message: "Email or mobile number is required",
});

/**
 * Normalize an Indian mobile number to its bare 10-digit form.
 * Strips spaces/dashes/parentheses and a leading +91 / 91 / 0.
 * Returns null when the result is not a valid Indian mobile number.
 */
function normalizeMobile(raw: string): string | null {
  let digits = raw.replace(/[\s\-()]/g, "");
  if (digits.startsWith("+91")) digits = digits.slice(3);
  else if (/^91\d{10}$/.test(digits)) digits = digits.slice(2);
  else if (/^0\d{10}$/.test(digits)) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

/**
 * Resolve a mobile number to the account email via StudentProfile.mobile.
 * Stored values may be bare 10-digit, +91…, 91… or 0… — match every variant.
 * Returns null when there is no match or the number matches more than one
 * distinct user (ambiguous numbers never log anyone in). parentMobile is
 * deliberately never matched.
 */
async function emailForMobile(mobile: string): Promise<string | null> {
  const variants = [mobile, `+91${mobile}`, `91${mobile}`, `0${mobile}`];
  const profiles = await prisma.studentProfile.findMany({
    where: { mobile: { in: variants } },
    select: { userId: true, user: { select: { email: true } } },
  });
  const userIds = new Set(profiles.map((p) => p.userId));
  if (userIds.size !== 1) return null;
  return profiles[0].user.email;
}

export async function POST(req: NextRequest) {
  try {
    const clientIp = getClientIp(req);
    const rateCheck = checkRateLimit(clientIp, "login");
    if (!rateCheck.success) {
      const res = errorResponse(
        "Too many login attempts. Please try again later.",
        429,
        "RATE_LIMITED"
      );
      res.headers.set("Retry-After", String(rateCheck.retryAfter));
      return res;
    }

    const body = await req.json();
    const parseResult = loginSchema.safeParse(body);
    if (!parseResult.success) {
      return errorResponse("Invalid email or password format", 400, "VALIDATION_ERROR");
    }

    const { password } = parseResult.data;
    const identifier = (parseResult.data.identifier || parseResult.data.email || "").trim();

    // Resolve the identifier to an account email. Anything containing '@'
    // is an email, exactly as before. Otherwise it is treated as a mobile
    // number; unknown / malformed / ambiguous numbers get the same generic
    // 401 as a wrong password (no account enumeration).
    let email: string;
    if (identifier.includes("@")) {
      if (!z.string().email().safeParse(identifier).success) {
        return errorResponse("Invalid email or password format", 400, "VALIDATION_ERROR");
      }
      email = identifier;
    } else {
      const mobile = normalizeMobile(identifier);
      const resolved = mobile ? await emailForMobile(mobile) : null;
      if (!resolved) {
        return errorResponse("Invalid credentials", 401, "UNAUTHORIZED");
      }
      email = resolved;
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !supabaseAnonKey) {
      return errorResponse("Authentication service is unavailable", 500, "INTERNAL");
    }

    const supabase = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (authError || !authData?.session) {
      return errorResponse("Invalid credentials", 401, "UNAUTHORIZED");
    }

    const dbUser = await prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        email: true,
        username: true,
        role: true,
        status: true,
        isProfileComplete: true,
        isFirstLogin: true,
      },
    });

    if (!dbUser) {
      return errorResponse("User record not found", 404, "NOT_FOUND");
    }

    if (dbUser.status !== "ACTIVE") {
      return errorResponse("Account is not active", 403, "FORBIDDEN");
    }

    return successResponse({
      accessToken: authData.session.access_token,
      refreshToken: authData.session.refresh_token,
      expiresIn: authData.session.expires_in ?? 3600,
      user: {
        id: dbUser.id,
        email: dbUser.email,
        username: dbUser.username,
        role: dbUser.role,
        status: dbUser.status,
        isProfileComplete: dbUser.isProfileComplete,
        isFirstLogin: dbUser.isFirstLogin,
      },
    });
  } catch (error) {
    console.error("[Auth Login]", error);
    return errorResponse("Internal server error", 500, "INTERNAL");
  }
}
