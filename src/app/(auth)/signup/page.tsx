"use client"

import * as React from "react"
import Link from "next/link"
import { Suspense } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { authClient, errorMessage, safeNextPath } from "@/components/dashboard/auth-client"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Loader2Icon } from "lucide-react"

export default function SignupPage() {
  return (
    <Suspense fallback={null}>
      <SignupForm />
    </Suspense>
  )
}

function SignupForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const next = safeNextPath(searchParams.get("next"))
  const [name, setName] = React.useState("")
  const [email, setEmail] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  // Ref guard alongside `pending` state, so rapid repeats before a
  // re-render cannot submit twice (same pattern as the project forms).
  const submitInFlight = React.useRef(false)

  const onSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (pending || submitInFlight.current) return
    submitInFlight.current = true
    setPending(true)
    setError(null)
    try {
      const { error } = await authClient().signUp.email({ name, email, password })
      if (error) {
        setError(errorMessage(error))
        setPending(false)
        submitInFlight.current = false
        return
      }
    } catch (err) {
      setError(errorMessage(err))
      setPending(false)
      submitInFlight.current = false
      return
    }
    router.push(next)
  }

  return (
    <form onSubmit={onSubmit} className="flex gap-1.5! flex-col!">
      <CardHeader>
        <CardTitle>Create your account</CardTitle>
        <CardDescription>Set up a self-hosted Repotrace instance for your repositories.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <Label htmlFor="name">Name</Label>
        <Input
          id="name"
          name="name"
          autoComplete="name"
          required
          placeholder="Ada Lovelace"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <Label htmlFor="email">Email</Label>
        <Input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          required
          placeholder="you@example.com"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <Label htmlFor="password">Password</Label>
        <Input
          id="password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          minLength={8}
          placeholder="At least 8 characters"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </CardContent>
      <CardFooter>
        <Button type="submit" disabled={pending} className="w-full">
          {pending && <Loader2Icon className="size-4 animate-spin" />}
          Create account
        </Button>
      </CardFooter>
      <div className="px-4! py-2! text-sm text-muted-foreground">
        Already have an account?{" "}
        <Link href={next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`} className="text-foreground hover:underline">
          Sign in
        </Link>
      </div>
    </form>
  )
}