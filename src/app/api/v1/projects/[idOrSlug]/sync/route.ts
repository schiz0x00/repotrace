import { requireScopedProject } from "@/lib/api/guard";
import { json, route } from "@/lib/http";
import { enqueueJob } from "@/lib/jobs/queue";

/** POST /api/v1/projects/:idOrSlug/sync — refresh the repository workspace */
export async function POST(request: Request, context: { params: Promise<{ idOrSlug: string }> }) {
  return route(async (req) => {
    const { idOrSlug } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug, { write: true });
    const jobId = await enqueueJob(project.id, "repository_sync", { dedupe: true });
    return json({ jobId }, 202);
  })(request);
}
