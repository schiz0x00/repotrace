import { loadVisibleJob, rereadJobStatus } from "@/app/api/v1/_lib/jobs";
import { json, route } from "@/lib/http";
import { cancelJob } from "@/lib/jobs/queue";

/** POST /api/v1/jobs/:id/cancel — cooperative cancellation */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return route(async (req) => {
    const { id } = await context.params;
    const job = await loadVisibleJob(req, id, { write: true });
    await cancelJob(job.id);
    // Report the row's actual status: a job that already finished keeps it.
    const status = (await rereadJobStatus(job.id)) ?? job.status;
    return json({ jobId: job.id, status });
  })(request);
}
