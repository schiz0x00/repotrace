import { z } from "zod";
import { requireAdmin, requirePrincipal } from "@/lib/api/guard";
import { json, jsonBody, queryParams, route } from "@/lib/http";
import {
  createProject,
  createProjectSchema,
  listProjects,
  projectToDto,
} from "@/lib/projects/service";

const listQuerySchema = z.object({
  includeStats: z
    .string()
    .optional()
    .transform((value) => value === "true"),
});

/** GET /api/v1/projects — list projects (a scoped key sees only its own). */
export async function GET(request: Request) {
  return route(async (req) => {
    const principal = await requirePrincipal(req);
    const { includeStats } = listQuerySchema.parse(queryParams(req));
    const projects = await listProjects({
      includeStats,
      ...(principal.type === "api_key" && principal.projectId ? { projectId: principal.projectId } : {}),
    });
    return json({ projects });
  })(request);
}

/** POST /api/v1/projects — create a project + repository configuration. */
export async function POST(request: Request) {
  return route(async (req) => {
    await requireAdmin(req);
    const body = createProjectSchema.parse(await jsonBody(req));
    const project = await createProject(body);
    return json({ project: projectToDto(project) }, 201);
  })(request);
}
