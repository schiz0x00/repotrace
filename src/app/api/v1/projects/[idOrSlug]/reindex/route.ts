import { z } from "zod";
import { requireScopedProject } from "@/lib/api/guard";
import { json, optionalJsonBody, route } from "@/lib/http";
import { enqueueJob } from "@/lib/jobs/queue";
import type { JobType } from "@/generated/prisma/enums";

const reindexBodySchema = z.strictObject({
  type: z.enum(["initial", "incremental", "full", "reembed"]).default("incremental"),
});

const JOB_TYPE_BY_MODE: Record<z.infer<typeof reindexBodySchema>["type"], JobType> = {
  initial: "initial_index",
  incremental: "incremental_index",
  full: "full_reindex",
  reembed: "reembed",
};

/** POST /api/v1/projects/:idOrSlug/reindex — enqueue an indexing job */
export async function POST(request: Request, context: { params: Promise<{ idOrSlug: string }> }) {
  return route(async (req) => {
    const { idOrSlug } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug, { write: true });
    const { type } = reindexBodySchema.parse(await optionalJsonBody(req));
    const jobType = JOB_TYPE_BY_MODE[type];
    const jobId = await enqueueJob(project.id, jobType, { dedupe: true });
    return json({ jobId, type: jobType }, 202);
  })(request);
}
