import { requireAdmin, requirePrincipal } from "@/lib/api/guard";
import { notFound } from "@/lib/errors";
import { prisma } from "@/lib/prisma";

/**
 * Loads a job for the caller, hiding jobs the credential cannot reach.
 * A project-scoped key sees only its own project's jobs — other projects'
 * jobs and project-less (operator-level) jobs are reported as missing, so
 * scoped keys cannot probe them. `write` requires an admin credential.
 */
export async function loadVisibleJob(request: Request, id: string, opts: { write?: boolean } = {}) {
  const principal = opts.write ? await requireAdmin(request) : await requirePrincipal(request);
  const job = await prisma().job.findUnique({
    where: { id },
    include: { project: { select: { slug: true, name: true } } },
  });
  if (!job) throw notFound("job_not_found", "Job not found");
  if (principal.type === "api_key" && principal.projectId !== null && job.projectId !== principal.projectId) {
    throw notFound("job_not_found", "Job not found");
  }
  return job;
}

/** Re-reads a job's status after a queue operation (the row is the source of truth). */
export async function rereadJobStatus(id: string) {
  const job = await prisma().job.findUnique({ where: { id }, select: { status: true } });
  return job?.status;
}
