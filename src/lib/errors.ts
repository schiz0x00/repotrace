import { ZodError } from "zod";

/** Application error carrying an HTTP status and a machine-readable code. */
export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export function badRequest(code: string, message: string, details?: unknown) {
  return new AppError(400, code, message, details);
}

export function unauthorized(code: string, message: string) {
  return new AppError(401, code, message);
}

export function forbidden(code: string, message: string) {
  return new AppError(403, code, message);
}

export function notFound(code: string, message: string) {
  return new AppError(404, code, message);
}

export function conflict(code: string, message: string) {
  return new AppError(409, code, message);
}

export function unavailable(code: string, message: string) {
  return new AppError(503, code, message);
}

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

/**
 * Normalizes anything thrown by a handler into an AppError. Validation
 * failures become 400s; unknown errors become an opaque 500 so internal
 * messages (SQL, hostnames, stack details) never reach the client.
 */
export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof ZodError) {
    return badRequest(
      "validation_error",
      "Request validation failed",
      err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    );
  }
  return new AppError(500, "internal_error", "Internal server error");
}

/** Error body shape shared by every API and MCP error. */
export function errorBody(err: unknown): ErrorBody {
  const app = toAppError(err);
  return {
    error: {
      code: app.code,
      message: app.message,
      ...(app.details !== undefined ? { details: app.details } : {}),
    },
  };
}

/** Maps an unknown error to an HTTP status. */
export function statusOf(err: unknown): number {
  return toAppError(err).status;
}
