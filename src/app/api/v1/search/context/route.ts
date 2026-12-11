import { executeContext, globalContextBodySchema } from "@/app/api/v1/_lib/search";
import { canAccessProject } from "@/lib/authn";
import { requirePrincipal } from "@/lib/api/guard";
import { notFound } from "@/lib/errors";
import { json, jsonBody, route } from "@/lib/http";
import { requireProjectByIdOrSlug } from "@/lib/projects/service";

/** POST /api/v1/search/context — curated context bundle for a question */
export async function POST(request: Request) {
  return route(async (req) => {
    const principal = await requirePrincipal(req);
    const parsed = globalContextBodySchema.parse(await jsonBody(req));
    const project = await requireProjectByIdOrSlug(parsed.project);
    if (!canAccessProject(principal, project.id)) {
      throw notFound("project_not_found", "Project not found");
    }
    return json(await executeContext(project.id, parsed));
  })(request);
}
