import { z } from "zod";
import { requirePrincipal } from "@/lib/api/guard";
import { json, queryParams, route } from "@/lib/http";
import { prisma } from "@/lib/prisma";
import { requireProjectByIdOrSlug } from "@/lib/projects/service";
import { JobStatus, JobType } from "@/generated/prisma/enums";

const jobsQuerySchema = z.object({
  project: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((value) => value || undefined),
  status: z.enum(JobStatus).optional(),
  type: z.enum(JobType).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** GET /api/v1/jobs?project=<slug|id>&status=&type=&limit= */
export async function GET(request: Request) {
  return route(async (req) => {
    const principal = await requirePrincipal(req);
    const parsed = jobsQuerySchema.parse(queryParams(req));

    // An unknown project is a 404, not an empty list. A scoped key is forced
    // to its own project regardless of the parameter (project-less jobs are
    // operator-level and stay hidden from it) — and the parameter is not even
    // resolved for it, so a scoped key cannot probe which other slugs exist
    // by distinguishing a 404 from its own (200) job list.
    const scopedProjectId =
      principal.type === "api_key" && principal.projectId !== null ? principal.projectId : undefined;
    let projectId = scopedProjectId;
    if (parsed.project && scopedProjectId === undefined) {
      const project = await requireProjectByIdOrSlug(parsed.project);
      projectId = project.id;
    }

    const where = {
      ...(projectId ? { projectId } : {}),
      ...(parsed.status ? { status: parsed.status } : {}),
      ...(parsed.type ? { type: parsed.type } : {}),
    };
    const [jobs, total] = await Promise.all([
      prisma().job.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: parsed.limit,
        include: { project: { select: { slug: true, name: true } } },
      }),
      prisma().job.count({ where }),
    ]);
    return json({ jobs, total });
  })(request);
}
