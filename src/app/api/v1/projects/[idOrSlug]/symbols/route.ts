import { z } from "zod";
import { requireScopedProject } from "@/lib/api/guard";
import { json, queryParams, route } from "@/lib/http";
import { searchSymbols } from "@/lib/search/structural";

const symbolsQuerySchema = z.object({
  q: z.string().trim().max(500).default(""),
  kind: z
    .string()
    .trim()
    .max(40)
    .optional()
    .transform((value) => value || undefined),
  language: z
    .string()
    .trim()
    .max(40)
    .optional()
    .transform((value) => value || undefined),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** GET /api/v1/projects/:idOrSlug/symbols?q=&kind=&language=&limit= */
export async function GET(request: Request, context: { params: Promise<{ idOrSlug: string }> }) {
  return route(async (req) => {
    const { idOrSlug } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug);
    const parsed = symbolsQuerySchema.parse(queryParams(req));
    const symbols = await searchSymbols(project.id, parsed.q, {
      limit: parsed.limit,
      kind: parsed.kind,
      language: parsed.language,
    });
    return json({ symbols });
  })(request);
}
