import { z } from "zod";
import { requireScopedProject } from "@/lib/api/guard";
import { json, queryParams, route } from "@/lib/http";
import { findTests } from "@/lib/search/structural";

const testsQuerySchema = z.object({
  symbol: z
    .string()
    .trim()
    .max(500)
    .optional()
    .transform((value) => value || undefined),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

/** GET /api/v1/projects/:idOrSlug/tests?symbol=&limit= */
export async function GET(request: Request, context: { params: Promise<{ idOrSlug: string }> }) {
  return route(async (req) => {
    const { idOrSlug } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug);
    const parsed = testsQuerySchema.parse(queryParams(req));
    const tests = await findTests(project.id, parsed.symbol, parsed.limit);
    return json({ tests });
  })(request);
}
