import { z } from "zod";
import { requireScopedProject } from "@/lib/api/guard";
import { json, queryParams, route } from "@/lib/http";
import { prisma } from "@/lib/prisma";
import { FileStatus } from "@/generated/prisma/enums";
import { escapeLike } from "@/lib/search/lexical";

const filesQuerySchema = z.object({
  path: z
    .string()
    .trim()
    .max(500)
    .optional()
    .transform((value) => value || undefined),
  status: z.enum(FileStatus).optional(),
  language: z
    .string()
    .trim()
    .max(40)
    .optional()
    .transform((value) => value || undefined),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

/** GET /api/v1/projects/:idOrSlug/files?path=&status=&language=&page=&pageSize= */
export async function GET(request: Request, context: { params: Promise<{ idOrSlug: string }> }) {
  return route(async (req) => {
    const { idOrSlug } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug);
    const parsed = filesQuerySchema.parse(queryParams(req));
    const where = {
      projectId: project.id,
      // Prisma `contains` is a LIKE pattern: escape %, _ and \ so the
      // filter matches the literal path text the caller typed.
      ...(parsed.path ? { path: { contains: escapeLike(parsed.path) } } : {}),
      ...(parsed.status ? { status: parsed.status } : {}),
      ...(parsed.language ? { language: parsed.language } : {}),
    };
    const [total, rows] = await Promise.all([
      prisma().file.count({ where }),
      prisma().file.findMany({
        where,
        // Path is unique per repository; id breaks any residual tie so
        // pagination never repeats or skips a row between pages.
        orderBy: [{ path: "asc" }, { id: "asc" }],
        skip: (parsed.page - 1) * parsed.pageSize,
        take: parsed.pageSize,
        select: {
          id: true,
          path: true,
          language: true,
          size: true,
          status: true,
          error: true,
          lastIndexedCommit: true,
          lastIndexedAt: true,
          _count: { select: { chunks: true, symbols: true } },
        },
      }),
    ]);
    return json({ files: rows, total, page: parsed.page, pageSize: parsed.pageSize });
  })(request);
}
