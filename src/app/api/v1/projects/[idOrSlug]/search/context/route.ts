import { executeContext, parseContextBody } from "@/app/api/v1/_lib/search";
import { requireScopedProject } from "@/lib/api/guard";
import { json, route } from "@/lib/http";

/** POST /api/v1/projects/:idOrSlug/search/context — curated context bundle */
export async function POST(request: Request, context: { params: Promise<{ idOrSlug: string }> }) {
  return route(async (req) => {
    const { idOrSlug } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug);
    return json(await executeContext(project.id, await parseContextBody(req)));
  })(request);
}
