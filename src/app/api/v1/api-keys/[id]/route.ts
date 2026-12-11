import { requireSession } from "@/lib/api/guard";
import { notFound } from "@/lib/errors";
import { json, route } from "@/lib/http";
import { prisma } from "@/lib/prisma";

/**
 * DELETE /api/v1/api-keys/:id — revoke a machine credential (session required).
 * Revoking an already-revoked key is idempotent and keeps its original
 * `revokedAt`; an unknown id is a 404.
 */
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  return route(async (req) => {
    await requireSession(req);
    const { id } = await context.params;
    const key = await prisma().apiKey.findUnique({ where: { id }, select: { revokedAt: true } });
    if (!key) throw notFound("api_key_not_found", "API key not found");
    if (!key.revokedAt) {
      await prisma().apiKey.updateMany({
        where: { id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return json({ revoked: true });
  })(request);
}
