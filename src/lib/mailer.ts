import nodemailer from "nodemailer";
import { env } from "@/lib/env";

export interface SentMail {
  to: string;
  subject: string;
  /**
   * "smtp" when delivered via SMTP, "console" when logged in development,
   * "dropped" when no transport is configured in production.
   */
  transport: "smtp" | "console" | "dropped";
}

/**
 * Sends an email. Without SMTP the message is printed to the console in
 * development; in production it is dropped with a notice, because reset
 * links are credentials and must not end up in log aggregation.
 */
export async function sendMail(to: string, subject: string, text: string): Promise<SentMail> {
  const cfg = env();
  if (cfg.SMTP_HOST) {
    const transporter = nodemailer.createTransport({
      host: cfg.SMTP_HOST,
      port: cfg.SMTP_PORT,
      secure: cfg.SMTP_PORT === 465,
      // Never send SMTP credentials over a connection that did not upgrade.
      requireTLS: cfg.SMTP_PORT !== 465 && !!cfg.SMTP_USER,
      auth: cfg.SMTP_USER ? { user: cfg.SMTP_USER, pass: cfg.SMTP_PASS } : undefined,
      // Tight bounds (nodemailer defaults are 2min connect / 10min socket
      // inactivity): this runs inside the password-reset request, so a
      // stalling SMTP server must not hold it open for minutes.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
    });
    try {
      await transporter.sendMail({ from: cfg.SMTP_FROM, to, subject, text });
    } finally {
      // Release the transport's connection even when the send failed; a
      // close failure must never mask the send's own outcome.
      try {
        transporter.close();
      } catch {
        // Nothing actionable: the connection is discarded with the process.
      }
    }
    return { to, subject, transport: "smtp" };
  }
  if (cfg.NODE_ENV === "production") {
    console.warn(`[mail] SMTP is not configured; dropped "${subject}" (set SMTP_HOST to deliver email)`);
    return { to, subject, transport: "dropped" };
  }
  console.log(`[mail:console] to=${to} subject="${subject}"\n${text}`);
  return { to, subject, transport: "console" };
}
