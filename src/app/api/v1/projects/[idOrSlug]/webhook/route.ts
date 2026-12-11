import { requireSession } from "@/lib/api/guard";
import { env } from "@/lib/env";
import { webhookSecretFor } from "@/lib/github/webhook";
import { json, route } from "@/lib/http";
import { requireProjectByIdOrSlug } from "@/lib/projects/service";

/**
 * GET /api/v1/projects/:idOrSlug/webhook — webhook endpoint configuration.
 * Returns a signing secret, so it requires a dashboard session; API keys
 * (even project-scoped ones for this project) must never receive it.
 */
export async function GET(request: Request, context: { params: Promise<{ idOrSlug: string }> }) {
  return route(async (req) => {
    await requireSession(req);
    const { idOrSlug } = await context.params;
    const project = await requireProjectByIdOrSlug(idOrSlug);
    const { secret, source } = webhookSecretFor(project.id);
    const base = env().BETTER_AUTH_URL.replace(/\/+$/, "");
    const response = json({
      webhook: {
        url: `${base}/api/v1/webhooks/github`,
        secret,
        secretSource: source,
        events: ["push"],
        contentType: "application/json",
      },
    });
    // Carries a signing secret; never let a cache store the response.
    response.headers.set("cache-control", "private, no-store");
    return response;
  })(request);
}
