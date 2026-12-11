import { loadVisibleJob } from "@/app/api/v1/_lib/jobs";
import { json, route } from "@/lib/http";

/** GET /api/v1/jobs/:id */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return route(async (req) => {
    const { id } = await context.params;
    const job = await loadVisibleJob(req, id);
    return json({ job });
  })(request);
}
