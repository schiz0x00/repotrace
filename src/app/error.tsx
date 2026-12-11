"use client"

import { useEffect } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

export default function Error({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => {
    console.error(error)
  }, [error])

  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-6 p-6">
      <Card size="sm" className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>Something went wrong</CardTitle>
          <CardDescription>An unexpected error occurred while loading this page.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {error.digest && <p className="font-mono text-xs break-all text-muted-foreground">{error.digest}</p>}
          <Button onClick={() => retry()} className="w-full">
            Try again
          </Button>
        </CardContent>
      </Card>
    </div>
  )
}
