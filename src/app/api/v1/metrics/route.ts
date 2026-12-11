import { z } from "zod";
import { requirePrincipal } from "@/lib/api/guard";
import { json, queryParams, route } from "@/lib/http";
import { metricSummaries } from "@/lib/metrics";
import { prisma } from "@/lib/prisma";

const metricsQuerySchema = z.object({
  hours: z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === "" ? 24 : Number(value)))
    .pipe(z.number().int().min(1).max(720)),
});

/** GET /api/v1/metrics?hours=24 — aggregated observability metrics */
export async function GET(request: Request) {
  return route(async (req) => {
    const principal = await requirePrincipal(req);
    const { hours } = metricsQuerySchema.parse(queryParams(req));
    // A scoped key only ever sees its own project's metrics and jobs.
    const projectId =
      principal.type === "api_key" && principal.projectId ? principal.projectId : undefined;
    const since = new Date(Date.now() - hours * 3600_000);
    const db = prisma();
    const [summaries, jobStatusCounts, queued, running] = await Promise.all([
      metricSummaries(hours, projectId),
      db.job.groupBy({
        by: ["status"],
        where: {
          createdAt: { gte: since },
          ...(projectId ? { projectId } : {}),
        },
        _count: true,
      }),
      db.job.count({
        where: { status: "queued", ...(projectId ? { projectId } : {}) },
      }),
      db.job.count({
        where: { status: "running", ...(projectId ? { projectId } : {}) },
      }),
    ]);
    return json({
      metrics: summaries,
      jobs: Object.fromEntries(jobStatusCounts.map((j) => [j.status, j._count])),
      queue: { queued, running },
      windowHours: hours,
    });
  })(request);
}
