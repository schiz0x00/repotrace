import Link from "next/link"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

export default function NotFound() {
  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-6 p-6">
      <Card size="sm" className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>Page not found</CardTitle>
          <CardDescription>The page you are looking for doesn’t exist or may have moved.</CardDescription>
        </CardHeader>
        <CardContent>
          <Button className="w-full" render={<Link href="/" />}>
            Return home
          </Button>
        </CardContent>
      </Card>
    </div>
  )
}
