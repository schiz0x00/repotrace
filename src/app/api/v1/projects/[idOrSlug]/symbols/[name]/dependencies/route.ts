import { z } from "zod";
import { requireScopedProject } from "@/lib/api/guard";
import { json, route } from "@/lib/http";
import { findSymbol } from "@/lib/search/structural";

/** GET /api/v1/projects/:idOrSlug/symbols/:name/dependencies */
export async function GET(
  request: Request,
  context: { params: Promise<{ idOrSlug: string; name: string }> },
) {
  return route(async (req) => {
    const { idOrSlug, name } = await context.params;
    const { project } = await requireScopedProject(req, idOrSlug);
    // Same 500-char bound as the MCP tools and the symbols `q` parameter:
    // a longer name can never match an indexed symbol.
    const symbolName = z.string().max(500).parse(name);
    const symbol = await findSymbol(project.id, symbolName);
    if (!symbol) return json({ symbol: symbolName, definition: null, dependencies: null });
    // Derived from the already-fetched symbol (findDependencies would look
    // it up again and could disagree if it changed between the two reads).
    const deps = {
      calls: symbol.calls,
      imports: symbol.imports,
      extends: symbol.extends,
      implements: symbol.implements,
    };
    return json({ symbol: symbolName, definition: symbol, dependencies: deps });
  })(request);
}
