import { executeSearch, parseSearchQuery } from "@/app/api/v1/_lib/search";
import { requireScopedProject } from "@/lib/api/guard";
import { json, route } from "@/lib/http";

/**
 * GET /api/v1/projects/:idOrSlug/search?q=...&mode=hybrid|lexical|semantic|symbol&limit=&chunkTypes=&languages=
 */
export async function GET(request: Request, context: { params: Promise<{ idOrSlug: string }> }) {
  return route(async (req) => {
    const { idOrSlug } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug);
    return json(await executeSearch(project.id, parseSearchQuery(req)));
  })(request);
}
