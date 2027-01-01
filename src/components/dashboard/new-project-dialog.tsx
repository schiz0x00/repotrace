"use client"

import * as React from "react"
import { useRouter } from "next/navigation"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Loader2Icon, ChevronDownIcon, PlusIcon } from "lucide-react"
import { apiErrorMessage, parsePatternLines } from "@/components/dashboard/types"

const PROVIDERS = [
  { value: "generic", label: "Generic (http / ssh / file)" },
  { value: "github", label: "GitHub" },
  { value: "gitlab", label: "GitLab" },
  { value: "bitbucket", label: "Bitbucket" },
]

export function NewProjectDialog() {
  const router = useRouter()
  const [open, setOpen] = React.useState(false)
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  // State, not form data: a collapsed section unmounts its fields, and losing
  // this one would index paths that were meant to be left out.
  const [excludeText, setExcludeText] = React.useState("")

  const reset = () => {
    setError(null)
    setPending(false)
    setExcludeText("")
  }

  // Ref guard (not just `pending` state): two rapid submits before React
  // re-renders would otherwise both pass the state check and create a
  // duplicate project (the slug retry just suffixes it).
  const submitInFlight = React.useRef(false)

  const onSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (pending || submitInFlight.current) return
    submitInFlight.current = true
    const form = new FormData(event.currentTarget)
    const text = (name: string) => {
      const value = form.get(name)
      return typeof value === "string" ? value.trim() : ""
    }
    const dimensionsRaw = text("embeddingDimensions")
    const dimensions = dimensionsRaw ? Number(dimensionsRaw) : undefined
    if (dimensions !== undefined && !Number.isInteger(dimensions)) {
      setError("Embedding dimensions must be a whole number.")
      submitInFlight.current = false
      return
    }
    const batchSizeRaw = text("embeddingBatchSize")
    const batchSize = batchSizeRaw ? Number(batchSizeRaw) : undefined
    if (batchSize !== undefined && !Number.isInteger(batchSize)) {
      setError("Embedding batch size must be a whole number.")
      submitInFlight.current = false
      return
    }
    const embedding: Record<string, string | number> = {}
    const provider = text("embeddingProvider")
    if (provider) embedding.provider = provider
    const apiUrl = text("embeddingApiUrl")
    if (apiUrl) embedding.apiUrl = apiUrl
    const apiKey = text("embeddingApiKey")
    if (apiKey) embedding.apiKey = apiKey
    const model = text("embeddingModel")
    if (model) embedding.model = model
    if (dimensions !== undefined) embedding.dimensions = dimensions
    if (batchSize !== undefined) embedding.batchSize = batchSize
    const credentials = text("token")
    const excludePatterns = parsePatternLines(excludeText)
    const body = {
      name: text("name"),
      description: text("description") || null,
      repoUrl: text("repoUrl"),
      provider: text("provider") || undefined,
      defaultBranch: text("defaultBranch") || undefined,
      credentials: credentials ? { token: credentials } : undefined,
      embedding: Object.keys(embedding).length > 0 ? embedding : undefined,
      excludePatterns: excludePatterns.length > 0 ? excludePatterns : undefined,
    }

    setPending(true)
    setError(null)
    let res: Response
    try {
      res = await fetch("/api/v1/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    } catch {
      setError("Could not create project. Please try again.")
      setPending(false)
      submitInFlight.current = false
      return
    }
    if (!res.ok) {
      const json = await res.json().catch(() => null)
      setError(apiErrorMessage(json, "Could not create project."))
      setPending(false)
      submitInFlight.current = false
      return
    }
    const { project } = (await res.json()) as { project: { slug: string } }
    try {
      const reindexRes = await fetch(`/api/v1/projects/${project.slug}/reindex`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "initial" }),
      })
      if (!reindexRes.ok) {
        const json = await reindexRes.json().catch(() => null)
        const message = (json as { error?: { message?: string } })?.error?.message ?? "Request failed."
        toast.error(`Project "${project.slug}" created, but indexing could not be started: ${message}`)
      } else {
        toast.success(`Project "${project.slug}" created — indexing started.`)
      }
    } catch {
      toast.error(`Project "${project.slug}" created, but indexing could not be started.`)
    }
    setOpen(false)
    setPending(false)
    submitInFlight.current = false
    router.refresh()
  }

  return (
    <Dialog open={open} onOpenChange={(value) => {
      // Closing mid-submit would let the in-flight completion close a later
      // reopening of this dialog and discard what was typed into it.
      if (!value && pending) return
      setOpen(value)
      if (value) reset()
    }}>
      <DialogTrigger render={<Button />}>
        <PlusIcon />
        New project
      </DialogTrigger>
      <DialogContent className="max-h-full overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New project</DialogTitle>
          <DialogDescription>Index a git repository for semantic, lexical, and structural search.</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="flex flex-col gap-3">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <Label htmlFor="name">Name</Label>
          <Input id="name" name="name" required placeholder="Order Service" />
          <Label htmlFor="description">Description</Label>
          <Textarea id="description" name="description" rows={2} placeholder="Optional description" className="min-h-16!" />
          <Label htmlFor="repoUrl">Repository URL</Label>
          <Input
            id="repoUrl"
            name="repoUrl"
            required
            placeholder="https://github.com/acme/order-service or git@… or file:///path"
          />
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="provider">Provider</Label>
              <Select defaultValue="generic" name="provider">
                <SelectTrigger id="provider" className="w-full">
                  <SelectValue placeholder="Provider" />
                </SelectTrigger>
                <SelectContent>
                  {PROVIDERS.map((p) => (
                    <SelectItem key={p.value} value={p.value}>
                      {p.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="defaultBranch">Default branch</Label>
              <Input id="defaultBranch" name="defaultBranch" placeholder="main" />
            </div>
          </div>
          <Collapsible>
            <CollapsibleTrigger render={<Button variant="ghost" size="sm" className="gap-1! text-muted-foreground" />}>
              <ChevronDownIcon />
              Optional credentials, exclusions &amp; embedding overrides
            </CollapsibleTrigger>
            <CollapsibleContent className="flex flex-col gap-3 pt-2">
              <Label htmlFor="excludePatterns">Excluded paths</Label>
              <Textarea
                id="excludePatterns"
                rows={3}
                spellCheck={false}
                className="min-h-16! font-mono! text-xs!"
                placeholder={"docs/archive\n**/*.generated.ts"}
                value={excludeText}
                onChange={(event) => setExcludeText(event.target.value)}
                aria-describedby="excludePatterns-help"
              />
              <p id="excludePatterns-help" className="text-xs text-muted-foreground">
                One pattern per line, from the repository root (use <code>**/</code> for any depth). Matching files
                are never indexed.
              </p>
              <Separator />
              <Label htmlFor="token">Access token</Label>
              <Input id="token" name="token" type="password" placeholder="For private repositories" autoComplete="off" />
              <Separator />
              <p className="text-xs text-muted-foreground">
                Leave blank to use the system-wide embedding configuration.
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="embeddingProvider">Provider</Label>
                  <Input id="embeddingProvider" name="embeddingProvider" placeholder="e.g. openai" />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="embeddingModel">Model</Label>
                  <Input id="embeddingModel" name="embeddingModel" placeholder="e.g. text-embedding-3-small" />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="embeddingApiUrl">API URL</Label>
                  <Input id="embeddingApiUrl" name="embeddingApiUrl" type="url" placeholder="https://…/v1" />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="embeddingApiKey">API key</Label>
                  <Input id="embeddingApiKey" name="embeddingApiKey" type="password" autoComplete="off" />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="embeddingDimensions">Dimensions</Label>
                  <Input id="embeddingDimensions" name="embeddingDimensions" type="number" min={1} max={8192} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="embeddingBatchSize">Batch size</Label>
                  <Input id="embeddingBatchSize" name="embeddingBatchSize" type="number" min={1} max={512} />
                </div>
              </div>
            </CollapsibleContent>
          </Collapsible>
          <DialogFooter showCloseButton>
            <Button type="submit" disabled={pending}>
              {pending && <Loader2Icon className="size-4 animate-spin" />}
              Create project
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}