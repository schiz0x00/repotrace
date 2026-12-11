import { loadVisibleJob, rereadJobStatus } from "@/app/api/v1/_lib/jobs";
import { json, route } from "@/lib/http";
import { retryJob } from "@/lib/jobs/queue";

/** POST /api/v1/jobs/:id/retry — re-enqueue a failed/cancelled job */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return route(async (req) => {
    const { id } = await context.params;
    const job = await loadVisibleJob(req, id, { write: true });
    await retryJob(job.id);
    // Report the row's actual status: a job that is not retryable keeps it.
    const status = (await rereadJobStatus(job.id)) ?? job.status;
    return json({ jobId: job.id, status });
  })(request);
}
