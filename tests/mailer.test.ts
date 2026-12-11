import { afterEach, describe, expect, it, vi } from "vitest";

interface FakeTransport {
  opts: Record<string, unknown>;
  sendMail: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

const mocks = vi.hoisted(() => ({
  transports: [] as FakeTransport[],
  sendMail: vi.fn(),
  close: vi.fn(),
}));

vi.mock("nodemailer", () => ({
  default: {
    createTransport: (opts: Record<string, unknown>) => {
      const transport: FakeTransport = { opts, sendMail: mocks.sendMail, close: mocks.close };
      mocks.transports.push(transport);
      return transport;
    },
  },
}));

import { sendMail } from "@/lib/mailer";
import { resetEnvCache } from "@/lib/env";

const ORIGINAL = {
  SMTP_HOST: process.env.SMTP_HOST,
  SMTP_PORT: process.env.SMTP_PORT,
  SMTP_USER: process.env.SMTP_USER,
  SMTP_PASS: process.env.SMTP_PASS,
};

function setSmtp(): void {
  process.env.SMTP_HOST = "smtp.example.test";
  process.env.SMTP_PORT = "587";
  process.env.SMTP_USER = "mailer-user";
  process.env.SMTP_PASS = "mailer-pass";
  resetEnvCache();
}

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCache();
  mocks.transports.length = 0;
  mocks.sendMail.mockReset();
  mocks.close.mockReset();
});


function setNodeEnv(value: string | undefined): void {
  const env = process.env as Record<string, string | undefined>;
  if (value === undefined) delete env.NODE_ENV;
  else env.NODE_ENV = value;
}

describe("sendMail without SMTP", () => {
  it("logs to the console in development and reports the console transport", async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      delete process.env.SMTP_HOST;
      setNodeEnv("development");
      resetEnvCache();
      await expect(sendMail("a@example.test", "Reset", "link-body")).resolves.toEqual({
        to: "a@example.test",
        subject: "Reset",
        transport: "console",
      });
      expect(log.mock.calls.flat().join("\n")).toContain("link-body");
    } finally {
      if (originalNodeEnv === undefined) setNodeEnv(undefined);
      else setNodeEnv(originalNodeEnv);
      resetEnvCache();
      log.mockRestore();
    }
  });

  it("drops the message in production without logging its body (reset links are credentials)", async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      delete process.env.SMTP_HOST;
      setNodeEnv("production");
      resetEnvCache();
      await expect(sendMail("a@example.test", "Reset", "secret-reset-link")).resolves.toEqual({
        to: "a@example.test",
        subject: "Reset",
        transport: "dropped",
      });
      const logged = [...warn.mock.calls, ...log.mock.calls].flat().join("\n");
      expect(logged).not.toContain("secret-reset-link");
      expect(logged).toContain("dropped");
    } finally {
      if (originalNodeEnv === undefined) setNodeEnv(undefined);
      else setNodeEnv(originalNodeEnv);
      resetEnvCache();
      warn.mockRestore();
      log.mockRestore();
    }
  });
});

describe("sendMail via SMTP", () => {
  it("bounds connection/greeting/socket waits and closes the transport", async () => {
    setSmtp();
    mocks.sendMail.mockResolvedValue({ messageId: "1" });
    await expect(sendMail("a@example.test", "Subject", "body")).resolves.toEqual({
      to: "a@example.test",
      subject: "Subject",
      transport: "smtp",
    });
    expect(mocks.transports).toHaveLength(1);
    const opts = mocks.transports[0].opts;
    expect(opts.connectionTimeout).toBe(10_000);
    expect(opts.greetingTimeout).toBe(10_000);
    expect(opts.socketTimeout).toBe(30_000);
    expect(opts.requireTLS).toBe(true);
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it("still closes the transport and propagates the error when sending fails", async () => {
    setSmtp();
    const failure = new Error("SMTP connection refused");
    mocks.sendMail.mockRejectedValue(failure);
    await expect(sendMail("a@example.test", "Subject", "body")).rejects.toBe(failure);
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });
});
