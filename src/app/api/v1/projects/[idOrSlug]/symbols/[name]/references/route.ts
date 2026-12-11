import { z } from "zod";
import { requireScopedProject } from "@/lib/api/guard";
import { json, queryParams, route } from "@/lib/http";
import { findReferences } from "@/lib/search/structural";

const referencesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/** GET /api/v1/projects/:idOrSlug/symbols/:name/references */
export async function GET(
  request: Request,
  context: { params: Promise<{ idOrSlug: string; name: string }> },
) {
  return route(async (req) => {
    const { idOrSlug, name } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug);
    // Same 500-char bound as the MCP tools and the symbols `q` parameter.
    const symbolName = z.string().max(500).parse(name);
    const { limit } = referencesQuerySchema.parse(queryParams(req));
    const refs = await findReferences(project.id, symbolName, limit);
    return json({ symbol: symbolName, references: refs });
  })(request);
}
