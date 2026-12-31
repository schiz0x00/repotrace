import { requireScopedProject } from "@/lib/api/guard";
import { json, jsonBody, route } from "@/lib/http";
import {
  deleteProject,
  projectToDto,
  updateProject,
  updateProjectSchema,
} from "@/lib/projects/service";

/** GET /api/v1/projects/:idOrSlug */
export async function GET(request: Request, context: { params: Promise<{ idOrSlug: string }> }) {
  return route(async (req) => {
    const { idOrSlug } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug);
    return json({ project: projectToDto(project) });
  })(request);
}

/** PATCH /api/v1/projects/:idOrSlug */
export async function PATCH(request: Request, context: { params: Promise<{ idOrSlug: string }> }) {
  return route(async (req) => {
    const { idOrSlug } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug, { write: true });
    const body = updateProjectSchema.parse(await jsonBody(req));
    const updated = await updateProject(project.id, body);
    return json({ project: projectToDto(updated), indexJobId: updated.indexJobId });
  })(request);
}

/** DELETE /api/v1/projects/:idOrSlug — enqueues async project teardown */
export async function DELETE(request: Request, context: { params: Promise<{ idOrSlug: string }> }) {
  return route(async (req) => {
    const { idOrSlug } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug, { write: true });
    await deleteProject(project.id);
    return json({ deleted: true, jobQueued: true });
  })(request);
}
