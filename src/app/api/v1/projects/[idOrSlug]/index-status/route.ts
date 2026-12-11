import { requireScopedProject } from "@/lib/api/guard";
import { resolveEmbeddingConfig } from "@/lib/embedding/provider";
import { json, route } from "@/lib/http";
import { prisma } from "@/lib/prisma";
import { countVectors } from "@/lib/qdrant";

/** GET /api/v1/projects/:idOrSlug/index-status */
export async function GET(request: Request, context: { params: Promise<{ idOrSlug: string }> }) {
  return route(async (req) => {
    const { idOrSlug } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug);
    const db = prisma();
    const embedding = await resolveEmbeddingConfig(project.id);
    const [files, symbols, chunks, vectors, failedFiles, activeJob, lastJob] = await Promise.all([
      db.file.count({ where: { projectId: project.id, status: "indexed" } }),
      db.symbol.count({ where: { projectId: project.id } }),
      db.chunk.count({ where: { projectId: project.id } }),
      // Vectors are counted for the effective embedding version only; an
      // unreachable Qdrant reports null (unknown), never a fake -1. The
      // client's own timeout is 5 minutes, so race it: a blackholed Qdrant
      // must not hang this read (or the dashboard page polling it).
      countWithTimeout(project.id, embedding.version),
      db.file.count({ where: { projectId: project.id, status: "failed" } }),
      db.job.findFirst({
        where: { projectId: project.id, status: { in: ["queued", "running"] } },
        // id tiebreak: jobs created in the same millisecond must resolve
        // deterministically instead of depending on physical row order.
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        include: { project: { select: { slug: true, name: true } } },
      }),
      db.job.findFirst({
        where: { projectId: project.id },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        include: { project: { select: { slug: true, name: true } } },
      }),
    ]);
    return json({
      indexStatus: {
        files,
        symbols,
        chunks,
        vectors,
        failedFiles,
        // Effective config uses "" for "unset"; the API contract is null.
        embeddingModel: embedding.model || null,
        embeddingDimensions: embedding.dimensions,
        embeddingVersion: embedding.version,
        status: project.status,
        lastIndexedCommit: project.repository?.lastKnownCommit ?? null,
        lastSuccessfulSync: project.repository?.lastSuccessfulSync ?? null,
        activeJob,
        lastJob,
      },
    });
  })(request);
}

async function countWithTimeout(projectId: string, version: number): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      countVectors(projectId, version).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 10_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
