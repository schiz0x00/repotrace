"use client"

import * as React from "react"
import Link from "next/link"
import { Suspense } from "react"
import { useSearchParams } from "next/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Card, CardContent } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { SearchIcon, Loader2Icon, CodeXmlIcon } from "lucide-react"
import type { SearchResponse } from "@/components/dashboard/types"
import { getJson } from "@/components/dashboard/project-actions"

const MODES = [
  { value: "hybrid", label: "Hybrid" },
  { value: "lexical", label: "Lexical" },
  { value: "semantic", label: "Semantic" },
  { value: "symbol", label: "Symbol" },
]

interface ProjectBrief {
  slug: string
  name: string
}

export default function SearchPage() {
  return (
    <Suspense fallback={null}>
      <SearchBody />
    </Suspense>
  )
}

function SearchBody() {
  const searchParams = useSearchParams()
  const projectParam = searchParams.get("project") ?? ""
  const [projects, setProjects] = React.useState<ProjectBrief[]>([])
  const [project, setProject] = React.useState(projectParam)
  const [query, setQuery] = React.useState("")
  const [mode, setMode] = React.useState("hybrid")
  const [result, setResult] = React.useState<SearchResponse | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [projectsLoading, setProjectsLoading] = React.useState(true)
  const [projectsError, setProjectsError] = React.useState<string | null>(null)
  const runId = React.useRef(0)

  React.useEffect(() => {
    let cancelled = false
    getJson<{ projects: ProjectBrief[] }>("/api/v1/projects")
      .then(({ projects }) => {
        if (cancelled) return
        setProjects(projects)
        setProject((prev) => prev || projects[0]?.slug || "")
      })
      .catch((err: Error) => {
        if (!cancelled) setProjectsError(err.message)
      })
      .finally(() => {
        if (!cancelled) setProjectsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // The initial state above only captures the first ?project= value. A
  // client-side navigation to /search?project=… while this page is already
  // mounted (e.g. from the command palette) must reselect the project.
  // Adjusting state during render (React's documented pattern for a changed
  // input) avoids an effect-sync cascade.
  const [lastProjectParam, setLastProjectParam] = React.useState(projectParam)
  if (projectParam !== lastProjectParam) {
    setLastProjectParam(projectParam)
    if (projectParam) setProject(projectParam)
  }

  const run = async () => {
    if (!project) {
      setError("Select a project first.")
      return
    }
    if (!query.trim()) return
    const id = ++runId.current
    setLoading(true)
    setError(null)
    try {
      const params = new URLSearchParams({ project, q: query, mode })
      const data = await getJson<SearchResponse>(`/api/v1/search?${params}`)
      if (runId.current === id) setResult(data)
    } catch (err) {
      if (runId.current === id) setError((err as Error).message)
    } finally {
      if (runId.current === id) setLoading(false)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold">Search</h1>
        <p className="mt-1 text-sm text-muted-foreground">Search across indexed code, tests, docs, and configuration.</p>
      </div>

      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          void run()
        }}
      >
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="project">Project</Label>
          <Select value={project || null} onValueChange={(value) => setProject(value ?? "")}>
            <SelectTrigger id="project" className="w-48!">
              <SelectValue placeholder={projectsLoading ? "Loading projects…" : "Select a project"} />
            </SelectTrigger>
            <SelectContent>
              {projects.map((p) => (
                <SelectItem key={p.slug} value={p.slug}>
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="mode">Mode</Label>
          <Select value={mode} onValueChange={(value) => setMode(value ?? "hybrid")}>
            <SelectTrigger id="mode" className="w-32!">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MODES.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="q">Query</Label>
          <div className="flex items-center gap-2">
            <Input
              id="q"
              autoFocus
              placeholder="What are you looking for?"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="w-72!"
            />
            <Button type="submit" disabled={loading}>
              {loading ? <Loader2Icon className="size-4 animate-spin" /> : <SearchIcon />}
              Search
            </Button>
          </div>
        </div>
      </form>

      {projectsError && (
        <Alert variant="destructive">
          <AlertDescription>Could not load projects: {projectsError}</AlertDescription>
        </Alert>
      )}

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {result && (
        <div className="flex flex-col gap-1! text-sm">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              {result.items.length} result{result.items.length === 1 ? "" : "s"} in {result.tookMs}ms
              {result.project ? ` in ${result.project.name}` : ""}
            </span>
            <Badge variant="ghost">{result.sources.vector} vector</Badge>
            <Badge variant="ghost">{result.sources.lexical} lexical</Badge>
            <Badge variant="ghost">{result.sources.symbol} symbol</Badge>
          </div>
          {result.warnings.length > 0 && (
            <Alert>
              <AlertDescription>
                {result.warnings.map((warning) => (
                  <div key={warning}>{warning}</div>
                ))}
              </AlertDescription>
            </Alert>
          )}
          {result.items.length === 0 && (
            <Alert>
              <AlertDescription>No matches. Try a different query or mode.</AlertDescription>
            </Alert>
          )}
          {result.items.map((item) => (
            <Card key={`${item.chunkId ?? ""}:${item.path}:${item.startLine}-${item.endLine}:${item.symbol ?? ""}`} size="sm">
              <CardContent className="flex flex-col gap-1.5!">
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="font-mono">{item.path}</span>
                  <span className="text-muted-foreground">:{item.startLine}</span>
                  {item.language && <Badge variant="outline">{item.language}</Badge>}
                  <Badge variant="secondary">{item.chunkType}</Badge>
                  {item.provenance.map((p) => (
                    <Badge key={p} variant="ghost">
                      {p}
                    </Badge>
                  ))}
                  <span className="ml-auto tabular-nums text-muted-foreground">{item.hybridScore.toFixed(2)}</span>
                </div>
                {item.symbol && (
                  <div className="font-mono text-xs text-muted-foreground">
                    {item.symbolKind ? `${item.symbolKind} ` : ""}
                    {item.symbol}
                  </div>
                )}
                <pre className="max-h-32 overflow-hidden text-xs leading-5 text-muted-foreground">
                  {item.content.slice(0, 600)}
                </pre>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {!result && !error && !projectsLoading && !projectsError && projects.length === 0 && (
        <Card>
          <CardContent className="flex flex-col items-center gap-2 py-10 text-muted-foreground">
            <CodeXmlIcon className="size-6" />
            <p className="text-sm">
              No projects yet.{" "}
              <Link href="/projects" className="text-foreground hover:underline">
                Create one
              </Link>{" "}
              to start searching.
            </p>
          </CardContent>
        </Card>
      )}
    </div>
  )
}