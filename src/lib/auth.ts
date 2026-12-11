import { APIError, betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { env } from "@/lib/env";
import { sendMail } from "@/lib/mailer";
import { prisma } from "@/lib/prisma";

/**
 * Enforces SIGNUP_MODE. Every dashboard account has full access to every
 * project (V1 has no roles), so registration must not be open by default:
 * `first-user` lets the operator bootstrap one account and then closes.
 *
 * KNOWN RACE (accepted, documented): the `first-user` check is a
 * `count() === 0` read, and Better Auth performs the actual user insert
 * through its adapter afterwards, on its own connection — no transaction
 * or lock taken in this hook spans that insert (an advisory lock taken
 * here would be released before the adapter writes). Two signups racing
 * on an empty database can therefore both pass the check and both create
 * full-access accounts. Exploiting it requires reaching the instance
 * during the brief bootstrap window before the operator's first signup
 * completes. Mitigation: bootstrap immediately after first deploy, then
 * set SIGNUP_MODE=closed. A provably atomic fix needs a claim mechanism
 * (e.g. a singleton claim row inserted before signup, reclaimed only
 * when still no user exists) — tracked as a known limitation, not
 * attempted here because a half-implemented claim can brick bootstrap.
 *
 * Note: no email-verification flow is configured, so `emailVerified`
 * stays false for every account forever. The dashboard must not present
 * that as a warning state.
 */
async function assertSignupAllowed(): Promise<void> {
  const mode = env().SIGNUP_MODE;
  if (mode === "open") return;
  if (mode === "first-user" && (await prisma().user.count()) === 0) return;
  throw new APIError("FORBIDDEN", {
    message: "Registration is disabled on this instance. Ask the operator for an account.",
  });
}

export const auth = betterAuth({
  appName: "Repotrace",
  database: prismaAdapter(prisma(), {
    provider: "postgresql",
  }),
  baseURL: env().BETTER_AUTH_URL,
  secret: env().BETTER_AUTH_SECRET,
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    maxPasswordLength: 128,
    // Password reset emails are sent through the configured SMTP transport
    // (or logged to the console in development).
    sendResetPassword: async ({ user, url }) => {
      await sendMail(
        user.email,
        "Reset your Repotrace password",
        `Reset your Repotrace password by visiting:\n${url}\n\nIf you did not request this, you can safely ignore this email.`,
      );
    },
  },
  databaseHooks: {
    user: {
      create: {
        before: async () => {
          await assertSignupAllowed();
        },
      },
    },
  },
  advanced: {
    useSecureCookies: env().USE_SECURE_COOKIES,
    defaultCookieAttributes: {
      httpOnly: true,
      sameSite: "strict",
      secure: env().USE_SECURE_COOKIES,
    },
  },
});
