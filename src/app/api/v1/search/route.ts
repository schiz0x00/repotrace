import { executeSearch, globalSearchQuerySchema } from "@/app/api/v1/_lib/search";
import { canAccessProject } from "@/lib/authn";
import { requirePrincipal } from "@/lib/api/guard";
import { notFound } from "@/lib/errors";
import { json, queryParams, route } from "@/lib/http";
import { requireProjectByIdOrSlug } from "@/lib/projects/service";

/** GET /api/v1/search?project=<slug|id>&q=...&mode=&limit= */
export async function GET(request: Request) {
  return route(async (req) => {
    const principal = await requirePrincipal(req);
    const parsed = globalSearchQuerySchema.parse(queryParams(req));
    const project = await requireProjectByIdOrSlug(parsed.project);
    // A project the credential cannot reach is reported as missing, exactly
    // like requireScopedProject, so scoped keys cannot probe slugs.
    if (!canAccessProject(principal, project.id)) {
      throw notFound("project_not_found", "Project not found");
    }
    return json(await executeSearch(project.id, parsed));
  })(request);
}
