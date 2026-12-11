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
 * The `first-user` check in the create.before hook is advisory only:
 * Better Auth performs the insert through its adapter inside the signup
 * transaction, while the count is read through this module's own Prisma
 * client, which cannot see another in-flight signup's uncommitted row —
 * two concurrent signups on an empty database can both pass it. The
 * create.after hook closes that race: Better Auth runs it only after the
 * signup transaction commits, so every racing signup that committed is
 * visible by then. It keeps exactly one account — the earliest by
 * (createdAt, id) — deletes the rest (sessions/accounts cascade), and
 * rejects a deleted signup with the same 403; the last racer to commit
 * always runs its after hook against the full set, so the single-survivor
 * invariant holds regardless of commit order. A racer that commits first
 * is indistinguishable from the operator's own bootstrap, so still
 * bootstrap immediately after first deploy, then set
 * SIGNUP_MODE=closed. If a Better Auth upgrade ever moves create.after
 * inside the transaction, re-verify this before relying on it.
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
    // Run Better Auth's multi-write flows (signup = user+account+session)
    // in a real transaction instead of the adapter's autocommit default:
    // a failure mid-signup must not leave an orphan user row that blocks
    // first-user bootstrap forever, and the create.after cleanup below
    // can only delete racing signups that have actually committed.
    transaction: true,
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
        after: async (user) => {
          if (env().SIGNUP_MODE !== "first-user") return;
          const survivor = await prisma().user.findFirst({
            select: { id: true },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          });
          if (!survivor) return;
          // Remove every account except the survivor. Racing after hooks
          // may run this concurrently or repeat it after an earlier hook
          // already cleaned up; the delete is idempotent either way.
          let cleaned = false;
          for (let attempt = 0; attempt < 3 && !cleaned; attempt++) {
            try {
              await prisma().user.deleteMany({ where: { id: { not: survivor.id } } });
              cleaned = true;
            } catch {
              if (attempt < 2) await new Promise((r) => setTimeout(r, 100));
            }
          }
          // A transient cleanup failure must not fail the survivor's own
          // bootstrap: its account is valid, and the before hook blocks
          // any further registration while it exists. A non-survivor is
          // rejected regardless — it must never receive a session.
          if (!cleaned && survivor.id === user.id) return;
          if (survivor.id !== user.id) {
            throw new APIError("FORBIDDEN", {
              message: "Registration is disabled on this instance. Ask the operator for an account.",
            });
          }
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
