import { z } from "zod";
import { generateApiKey } from "@/lib/api-keys";
import { requireSession } from "@/lib/api/guard";
import { json, jsonBody, route } from "@/lib/http";
import { prisma } from "@/lib/prisma";
import { requireProjectByIdOrSlug } from "@/lib/projects/service";

const createApiKeySchema = z.object({
  name: z.string().trim().min(1).max(120),
  /** Project scope: a project id or slug, or null/omitted for an unscoped key. */
  projectId: z.string().trim().min(1).max(200).optional().nullable(),
});

/** GET /api/v1/api-keys — list machine credentials (metadata only, session required) */
export async function GET(request: Request) {
  return route(async (req) => {
    await requireSession(req);
    const keys = await prisma().apiKey.findMany({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        projectId: true,
        project: { select: { slug: true, name: true } },
        lastUsedAt: true,
        revokedAt: true,
        createdAt: true,
      },
    });
    return json({ apiKeys: keys });
  })(request);
}

/**
 * POST /api/v1/api-keys — create a machine credential (MCP/API access).
 * The plaintext key is returned exactly once; only its hash is stored.
 */
export async function POST(request: Request) {
  return route(async (req) => {
    await requireSession(req);
    const body = createApiKeySchema.parse(await jsonBody(req));
    const projectId = body.projectId
      ? (await requireProjectByIdOrSlug(body.projectId)).id
      : null;
    const { plaintext, prefix, hash } = generateApiKey();
    const created = await prisma().apiKey.create({
      data: { name: body.name, keyPrefix: prefix, keyHash: hash, projectId },
      select: { id: true, name: true, projectId: true },
    });
    const response = json(
      { apiKey: { id: created.id, name: created.name, key: plaintext, prefix, projectId: created.projectId } },
      201,
    );
    // The plaintext key is shown exactly once; never let a cache store it.
    response.headers.set("cache-control", "private, no-store");
    return response;
  })(request);
}
