import { z } from "zod";

/**
 * All infrastructure configuration flows through environment variables.
 * Values are validated once, on first access, and cached for the lifetime of
 * the process.
 */

const optionalBool = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => (v === undefined || v === "" ? undefined : v === "true" || v === "1"));

/** Placeholder values shipped in `.env.example`; never acceptable as secrets. */
const PLACEHOLDER = /^(replace-with-|change-?me|your-)/i;

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),

  DATABASE_URL: z.string().min(1),

  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),

  QDRANT_URL: z.string().min(1).default("http://localhost:6333"),
  QDRANT_API_KEY: z.string().default(""),

  BETTER_AUTH_SECRET: z
    .string()
    .min(32, "must be at least 32 characters (generate with: openssl rand -base64 32)")
    .refine((v) => !PLACEHOLDER.test(v), "is still the .env.example placeholder; generate a real secret"),
  BETTER_AUTH_URL: z.url().default("http://localhost:3000"),
  // Unset: derived from BETTER_AUTH_URL (secure when the public URL is https).
  USE_SECURE_COOKIES: optionalBool,

  // Who may register a dashboard account:
  //   first-user — only while no account exists (bootstrap the operator)
  //   open       — anyone who can reach the instance
  //   closed     — nobody
  SIGNUP_MODE: z.enum(["first-user", "open", "closed"]).default("first-user"),

  // Embedding provider (OpenAI-compatible). Per-project overrides exist in the
  // project table; these values are the system-wide defaults.
  EMBEDDING_PROVIDER: z.string().default("openai-compatible"),
  EMBEDDING_API_URL: z.string().default(""),
  EMBEDDING_API_KEY: z.string().default(""),
  EMBEDDING_MODEL: z.string().default(""),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().max(8192).default(1024),
  EMBEDDING_BATCH_SIZE: z.coerce.number().int().min(1).max(512).default(32),
  EMBEDDING_VERSION: z.coerce.number().int().min(1).default(1),
  // Capped at 24h: AbortSignal.timeout throws a RangeError above 2^32-1 ms,
  // and no single embedding request should run anywhere near a day.
  EMBEDDING_TIMEOUT_MS: z.coerce.number().int().min(1000).max(86_400_000).default(120_000),
  EMBEDDING_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(3),

  // GitHub webhook signature verification
  GITHUB_WEBHOOK_SECRET: z.string().default(""),

  // Repository workspaces
  WORKSPACE_DIR: z.string().min(1).default("data/workspaces"),
  WORKSPACE_RETENTION_DAYS: z.coerce.number().int().min(0).default(7),
  // file:// repository URLs let anyone who can create a project index any git
  // repository readable by the worker. Unset: allowed outside production only.
  ALLOW_LOCAL_REPOS: optionalBool,

  // 32-byte base64 key used to encrypt repository credentials at rest.
  // Optional, but required as soon as a credential is stored.
  REPO_CREDENTIALS_KEY: z
    .string()
    .default("")
    .refine((v) => !PLACEHOLDER.test(v), "is still the .env.example placeholder; generate a real key or leave it empty")
    .refine(
      (v) => v === "" || Buffer.from(v, "base64").length === 32,
      "must be a base64-encoded 32-byte key (generate with: openssl rand -base64 32)",
    ),

  // Outbound email for password reset (SMTP). When unset, reset links are
  // logged to the console in development and withheld in production.
  SMTP_HOST: z.string().default(""),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: z.string().default(""),
  SMTP_PASS: z.string().default(""),
  SMTP_FROM: z.string().default("repotrace@localhost"),

  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(2),
  JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  JOB_RETRY_BACKOFF_MS: z.coerce.number().int().min(0).default(5000),

  MAX_FILE_SIZE_BYTES: z.coerce.number().int().min(1).default(1_000_000),

  // Hard bound on any single git subprocess (clone/fetch/diff). Generous
  // enough for a large first clone on a slow link; without it a remote that
  // accepts the connection but never answers stalls the job indefinitely.
  // Capped at 24h so the value always fits the timers execFile uses.
  GIT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(86_400_000).default(3600_000),

  // Metric events and webhook delivery records older than this are pruned by
  // the worker (0 disables pruning).
  METRICS_RETENTION_DAYS: z.coerce.number().int().min(0).default(30),
});

type ParsedEnv = z.infer<typeof EnvSchema>;

export interface Env extends Omit<ParsedEnv, "USE_SECURE_COOKIES" | "ALLOW_LOCAL_REPOS"> {
  USE_SECURE_COOKIES: boolean;
  ALLOW_LOCAL_REPOS: boolean;
}

/** Parses and validates an environment map. Exported for tests. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  const data = parsed.data;
  return {
    ...data,
    // Parse rather than prefix-match: URL schemes are case-insensitive, so
    // "HTTPS://…" must still derive secure cookies.
    USE_SECURE_COOKIES: data.USE_SECURE_COOKIES ?? new URL(data.BETTER_AUTH_URL).protocol === "https:",
    ALLOW_LOCAL_REPOS: data.ALLOW_LOCAL_REPOS ?? data.NODE_ENV !== "production",
  };
}

let cached: Env | null = null;

/** Validated environment. Throws a descriptive error on first use if invalid. */
export function env(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

/** Drops the cached environment so the next `env()` call re-reads it (tests). */
export function resetEnvCache(): void {
  cached = null;
}
