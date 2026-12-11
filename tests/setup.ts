/**
 * Hermetic test environment.
 *
 * Unit tests must pass with no services running and no developer `.env`:
 * values a developer exported (or a `.env` file would provide) must not change
 * unit-test behaviour. So this file deliberately does NOT load `.env`; it only
 * fills in deterministic defaults for variables that are unset (or still hold
 * an `.env.example` placeholder). Real values supplied by the environment —
 * e.g. by the integration-test container — are left untouched.
 *
 * This runs before any app module is imported (vitest `setupFiles`), so
 * `env()` sees these defaults on first access.
 */

const PLACEHOLDER = /^(replace-with-|change-?me|your-)/i;

function fillIfUnset(name: string, value: string): void {
  const current = process.env[name];
  if (current === undefined || current === "" || PLACEHOLDER.test(current)) {
    process.env[name] = value;
  }
}

fillIfUnset("NODE_ENV", "test");
fillIfUnset("DATABASE_URL", "postgresql://test:test@localhost:5432/repotrace_test");
fillIfUnset("BETTER_AUTH_SECRET", "test-secret-test-secret-test-secret-1234");
// Base64 of 32 bytes ("k" repeated), the same shape `openssl rand -base64 32` produces.
fillIfUnset("REPO_CREDENTIALS_KEY", Buffer.alloc(32, 0x6b).toString("base64"));
